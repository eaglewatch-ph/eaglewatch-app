import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  loadUnfinishedDoc201Imports,
  unfinishedImportBlock,
  unfinishedImportBlockMessage,
  mapUnfinishedRows,
  mapCommittedRefs,
  readAllUnfinishedDoc201Imports,
  unfinishedAgeLabel,
  classifyUnfinished,
  unfinishedImportSavingMessage,
  DOC201_COMMIT_LEASE_MINUTES,
  UNFINISHED_CHECK_FAILED,
} from '../unfinished'

// A thenable query builder that records every call and resolves to `result`.
function fakeAdmin(result: { data?: unknown; error?: unknown }) {
  const calls: Array<[string, unknown[]]> = []
  const q: any = new Proxy({}, {
    get(_t, prop: string) {
      if (prop === 'then') return (res: (v: unknown) => void) => res({ data: null, error: null, ...result })
      return (...args: unknown[]) => { calls.push([prop, args]); return q }
    },
  })
  const from = vi.fn(() => q)
  return { admin: { from } as any, calls, from }
}

afterEach(() => vi.restoreAllMocks())

describe('mapUnfinishedRows', () => {
  it('maps the json-path diffStats and tolerates a plan without counters', () => {
    expect(mapUnfinishedRows([
      { id: 'a', source_filename: 'x.xls', file_date: '2026-10-20', created_at: '2026-10-29T01:00:00Z', diffStats: { recordsCreated: 5, recordsUpdated: 2 } },
      { id: 'b', source_filename: null, file_date: null, created_at: '2026-10-29T02:00:00Z', diffStats: null },
    ])).toEqual([
      { importId: 'a', sourceFilename: 'x.xls', fileDate: '2026-10-20', startedAt: '2026-10-29T01:00:00Z', unfinishedSince: '2026-10-29T01:00:00Z', recordsCreated: 5, recordsUpdated: 2 },
      { importId: 'b', sourceFilename: 'the 201 list', fileDate: null, startedAt: '2026-10-29T02:00:00Z', unfinishedSince: '2026-10-29T02:00:00Z', recordsCreated: 0, recordsUpdated: 0 },
    ])
  })
  it('unfinishedSince is commit_started_at when a claim is held, else created_at', () => {
    const [claimed, unclaimed] = mapUnfinishedRows([
      { id: 'a', created_at: '2026-10-29T01:00:00Z', commit_started_at: '2026-10-29T05:00:00Z' },
      { id: 'b', created_at: '2026-10-29T02:00:00Z', commit_started_at: null },
    ])
    expect(claimed.startedAt).toBe('2026-10-29T01:00:00Z')
    expect(claimed.unfinishedSince).toBe('2026-10-29T05:00:00Z')
    expect(unclaimed.unfinishedSince).toBe('2026-10-29T02:00:00Z')
  })
  it('returns [] for a non-array', () => {
    expect(mapUnfinishedRows(null)).toEqual([])
  })
})

describe('loadUnfinishedDoc201Imports', () => {
  it('selects only the diffStats json path, never parsed_payload or the whole plan', async () => {
    const { admin, calls, from } = fakeAdmin({ data: [] })
    await loadUnfinishedDoc201Imports(admin)
    expect(from).toHaveBeenCalledWith('doc201_import_batches')
    const select = calls.find(([m]) => m === 'select')![1][0] as string
    expect(select).toContain('diffStats:commit_plan->diffStats')
    expect(select).not.toContain('parsed_payload')
    expect(select).not.toMatch(/commit_plan(?!->)/)
    expect(calls).toContainEqual(['eq', ['status', 'preview']])
    // a stored plan OR a live claim (a first attempt that has not staged yet)
    const [orFilter] = calls.find(([m]) => m === 'or')![1] as [string]
    expect(orFilter).toMatch(/^commit_plan\.not\.is\.null,commit_started_at\.gte\.\d{4}-\d{2}-\d{2}T/)
    expect(calls).toContainEqual(['order', ['created_at', { ascending: true }]])
  })
  it('degrades to [] with a constant-message log on a read error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = fakeAdmin({ error: { code: 'XX', message: 'boom' } })
    expect(await loadUnfinishedDoc201Imports(admin)).toEqual([])
    expect(err.mock.calls[0][0]).toBe('[doc201 import] unfinished imports read failed')
  })
})

describe('unfinishedImportBlock', () => {
  it('is null when no other batch is unfinished', async () => {
    const { admin } = fakeAdmin({ data: [] })
    expect(await unfinishedImportBlock(admin, 'self')).toBeNull()
  })
  it('names the stuck batch and excludes the batch being committed', async () => {
    const { admin, calls } = fakeAdmin({ data: [{ id: 'other', source_filename: 'old.xls' }] })
    const msg = await unfinishedImportBlock(admin, 'self')
    expect(msg).toBe(unfinishedImportBlockMessage('old.xls'))
    expect(msg).toBe('An earlier import (old.xls) stopped halfway. Finish it first (the Finish import button on this page), then upload this file again.')
    expect(calls).toContainEqual(['neq', ['id', 'self']])
  })
  it('does not add a neq when there is nothing to exclude', async () => {
    const { admin, calls } = fakeAdmin({ data: [] })
    await unfinishedImportBlock(admin)
    expect(calls.find(([m]) => m === 'neq')).toBeUndefined()
  })
  it('fails closed on a read error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = fakeAdmin({ error: { code: 'XX' } })
    expect(await unfinishedImportBlock(admin, 'self')).toBe(UNFINISHED_CHECK_FAILED)
  })
})

// ---- commit lease + supersession (R1-B1 / R1-B2) ----

// Resolves each successive admin.from(...) chain to the next result, so a test
// can answer the stuck-batch read and the committed-batch read differently.
function fakeAdminSeq(results: Array<{ data?: unknown; error?: unknown }>) {
  const calls: Array<[string, unknown[]]>[] = []
  let n = 0
  const from = vi.fn(() => {
    const mine: Array<[string, unknown[]]> = []
    calls.push(mine)
    const result = results[Math.min(n++, results.length - 1)]
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: (v: unknown) => void) => res({ data: null, error: null, ...result })
        return (...args: unknown[]) => { mine.push([prop, args]); return q }
      },
    })
    return q
  })
  return { admin: { from } as any, calls, from }
}

const NOW = Date.parse('2026-10-30T12:00:00.000Z')
const minutesAgo = (m: number, extraMs = 0) => new Date(NOW - m * 60_000 - extraMs).toISOString()
const NEWER = { sourceFilename: 'new.xls', fileDate: '2026-10-27', importedAt: '2026-10-29T02:00:00.000Z' }
const STUCK = { fileDate: '2026-10-20', createdAt: '2026-10-28T01:00:00.000Z', commitStartedAt: null }

describe('classifyUnfinished', () => {
  it('lease edge: a claim exactly at the lease is still saving, one millisecond older is stopped', () => {
    expect(DOC201_COMMIT_LEASE_MINUTES).toBe(10)
    const atEdge = classifyUnfinished({ ...STUCK, commitStartedAt: minutesAgo(10) }, [], NOW)
    expect(atEdge).toEqual({ state: 'saving', savingSince: minutesAgo(10), supersededBy: null })
    expect(classifyUnfinished({ ...STUCK, commitStartedAt: minutesAgo(10, 1) }, [], NOW).state).toBe('stopped')
    expect(classifyUnfinished({ ...STUCK, commitStartedAt: minutesAgo(1) }, [], NOW).state).toBe('saving')
  })

  it('a live claim wins over supersession', () => {
    expect(classifyUnfinished({ ...STUCK, commitStartedAt: minutesAgo(2) }, [NEWER], NOW).state).toBe('saving')
  })

  it('superseded needs a committed batch imported after the stuck one was staged with a same-or-later as-of date', () => {
    const c = classifyUnfinished(STUCK, [NEWER], NOW)
    expect(c).toEqual({ state: 'superseded', savingSince: null, supersededBy: { sourceFilename: 'new.xls', fileDate: '2026-10-27' } })
    // same as-of date counts
    expect(classifyUnfinished(STUCK, [{ ...NEWER, fileDate: '2026-10-20' }], NOW).state).toBe('superseded')
    // an earlier as-of date does not
    expect(classifyUnfinished(STUCK, [{ ...NEWER, fileDate: '2026-10-19' }], NOW).state).toBe('stopped')
    // imported before the stuck batch was staged does not (and equal is not "after")
    expect(classifyUnfinished(STUCK, [{ ...NEWER, importedAt: '2026-10-27T00:00:00.000Z' }], NOW).state).toBe('stopped')
    expect(classifyUnfinished(STUCK, [{ ...NEWER, importedAt: STUCK.createdAt }], NOW).state).toBe('stopped')
    // a committed batch with no as-of date cannot prove it is newer than a dated one
    expect(classifyUnfinished(STUCK, [{ ...NEWER, fileDate: null }], NOW).state).toBe('stopped')
    expect(classifyUnfinished(STUCK, [], NOW).state).toBe('stopped')
  })

  it('a stuck batch with no as-of date is superseded by any later commit', () => {
    expect(classifyUnfinished({ ...STUCK, fileDate: null }, [{ ...NEWER, fileDate: null }], NOW).state).toBe('superseded')
    expect(classifyUnfinished({ ...STUCK, fileDate: null }, [NEWER], NOW).state).toBe('superseded')
  })

  it('names the most recently saved of several newer imports', () => {
    const later = { sourceFilename: 'later.xls', fileDate: '2026-10-28', importedAt: '2026-10-29T09:00:00.000Z' }
    expect(classifyUnfinished(STUCK, [NEWER, later], NOW).supersededBy).toEqual({ sourceFilename: 'later.xls', fileDate: '2026-10-28' })
  })
})

describe('mapCommittedRefs', () => {
  it('keeps only rows with an imported_at and tolerates a non-array', () => {
    expect(mapCommittedRefs([
      { id: 'a', source_filename: 'x.xls', file_date: '2026-10-20', imported_at: '2026-10-29T00:00:00Z' },
      { id: 'b', source_filename: null, file_date: null, imported_at: null },
    ])).toEqual([{ sourceFilename: 'x.xls', fileDate: '2026-10-20', importedAt: '2026-10-29T00:00:00Z' }])
    expect(mapCommittedRefs(undefined)).toEqual([])
  })
})

describe('loadUnfinishedDoc201Imports — states', () => {
  const stuckRow = (over: Record<string, unknown> = {}) => ({
    id: 'a', source_filename: 'old.xls', file_date: '2026-10-20', created_at: '2026-10-28T01:00:00.000Z',
    commit_started_at: null, diffStats: { recordsCreated: 1, recordsUpdated: 2 }, ...over,
  })

  it('selects commit_started_at, reads committed batches by their four small columns, and tags each row', async () => {
    const { admin, calls } = fakeAdminSeq([
      { data: [stuckRow(), stuckRow({ id: 'b', commit_started_at: new Date().toISOString() })] },
      { data: [{ id: 'n', source_filename: 'new.xls', file_date: '2026-10-27', imported_at: '2026-10-29T02:00:00.000Z' }] },
    ])
    const out = await loadUnfinishedDoc201Imports(admin)
    expect(calls[0].find(([m]) => m === 'select')![1][0]).toContain('commit_started_at')
    const committedSelect = calls[1].find(([m]) => m === 'select')![1][0] as string
    expect(committedSelect).toBe('id, source_filename, file_date, imported_at')
    expect(calls[1]).toContainEqual(['eq', ['status', 'committed']])
    expect(calls[1]).toContainEqual(['gt', ['imported_at', '2026-10-28T01:00:00.000Z']])
    // b is saving (live claim) even though it is also overtaken; a is superseded
    expect(out.map((r) => r.state)).toEqual(['superseded', 'saving'])
    expect(out[0].supersededBy).toEqual({ sourceFilename: 'new.xls', fileDate: '2026-10-27' })
    expect(out[1].savingSince).toEqual(expect.any(String))
  })

  it('a failed committed read leaves rows stopped (Finish stays available) and logs a constant message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = fakeAdminSeq([{ data: [stuckRow()] }, { error: { code: 'XX' } }])
    const out = await loadUnfinishedDoc201Imports(admin)
    expect(out.map((r) => r.state)).toEqual(['stopped'])
    expect(err.mock.calls[0][0]).toBe('[doc201 import] committed batches read failed')
  })
})

describe('unfinishedImportBlock — states', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'x', source_filename: 'old.xls', file_date: '2026-10-20', created_at: '2026-10-28T01:00:00.000Z', commit_started_at: null, ...over,
  })
  const committed = [{ id: 'n', source_filename: 'new.xls', file_date: '2026-10-27', imported_at: '2026-10-29T02:00:00.000Z' }]

  it('blocks on a batch another admin is saving right now, naming when it started', async () => {
    const started = new Date(Date.now() - 60_000).toISOString()
    const { admin } = fakeAdminSeq([{ data: [row({ commit_started_at: started })] }, { data: [] }])
    const msg = await unfinishedImportBlock(admin, 'self')
    expect(msg).toBe(unfinishedImportSavingMessage('old.xls', started))
    expect(msg).toMatch(/^Another import \(old\.xls\) is still saving \(started .+\)\. Wait a few minutes, then reload the page and upload this file again\.$/)
  })

  it('never blocks on a superseded batch', async () => {
    const { admin } = fakeAdminSeq([{ data: [row()] }, { data: committed }])
    expect(await unfinishedImportBlock(admin, 'self')).toBeNull()
  })

  it('skips a superseded batch but still blocks on a stopped one behind it', async () => {
    const { admin } = fakeAdminSeq([
      { data: [row({ id: 'old' }), row({ id: 'mid', source_filename: 'mid.xls', file_date: '2026-10-29', created_at: '2026-10-29T10:00:00.000Z' })] },
      { data: committed },
    ])
    expect(await unfinishedImportBlock(admin, 'self')).toBe(unfinishedImportBlockMessage('mid.xls'))
  })

  it('fails closed when the committed read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { admin } = fakeAdminSeq([{ data: [row()] }, { error: { code: 'XX' } }])
    expect(await unfinishedImportBlock(admin, 'self')).toBe(UNFINISHED_CHECK_FAILED)
  })
})

// ---- round 2: a live claim with no plan yet, and the lease vs maxDuration ----

describe('claimed but not yet staged first attempts', () => {
  afterEach(() => vi.useRealTimers())

  it('both readers filter on a stored plan OR a claim younger than the lease', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const staleBefore = new Date(NOW - DOC201_COMMIT_LEASE_MINUTES * 60_000).toISOString()
    const loader = fakeAdminSeq([{ data: [] }])
    await loadUnfinishedDoc201Imports(loader.admin)
    const guard = fakeAdminSeq([{ data: [] }])
    await unfinishedImportBlock(guard.admin, 'self')
    for (const calls of [loader.calls[0], guard.calls[0]]) {
      expect(calls).toContainEqual(['or', [`commit_plan.not.is.null,commit_started_at.gte.${staleBefore}`]])
      expect(calls.find(([m]) => m === 'not')).toBeUndefined()
      expect(calls).toContainEqual(['eq', ['status', 'preview']])
    }
  })

  it('the loader shows such a row as saving, with no plan counters, and still never selects the plan or payload', async () => {
    const { admin, calls } = fakeAdminSeq([
      { data: [{ id: 'c', source_filename: 'f.xls', file_date: '2026-10-30', created_at: new Date().toISOString(), commit_started_at: new Date().toISOString(), diffStats: null }] },
      { data: [] },
    ])
    const [row] = await loadUnfinishedDoc201Imports(admin)
    expect(row).toMatchObject({ importId: 'c', state: 'saving', recordsCreated: 0, recordsUpdated: 0 })
    const select = calls[0].find(([m]) => m === 'select')![1][0] as string
    expect(select).not.toContain('parsed_payload')
    expect(select).not.toMatch(/commit_plan(?!->)/)
  })

  it('the guard blocks on such a row as another admin saving', async () => {
    const started = new Date(Date.now() - 30_000).toISOString()
    const { admin } = fakeAdminSeq([
      { data: [{ id: 'c', source_filename: 'f.xls', file_date: '2026-10-30', created_at: new Date().toISOString(), commit_started_at: started }] },
      { data: [] },
    ])
    expect(await unfinishedImportBlock(admin, 'self')).toBe(unfinishedImportSavingMessage('f.xls', started))
  })
})

describe('commit lease vs server-action maxDuration', () => {
  it('stays well above the dashboard layout maxDuration', () => {
    const layout = fs.readFileSync(path.resolve(__dirname, '../../../../../layout.tsx'), 'utf8')
    const m = layout.match(/export const maxDuration = (\d+)/)
    expect(m).not.toBeNull()
    const maxDurationSeconds = Number(m![1])
    expect(DOC201_COMMIT_LEASE_MINUTES * 60).toBeGreaterThanOrEqual(maxDurationSeconds * 5)
  })
})

// ---- readAllUnfinishedDoc201Imports: complete + throwing ----

// A fake admin whose range() answers from per-table row arrays (or an error at a
// given page), so fetchAllRows really pages through it.
function pagedAdmin(tables: { preview: any[]; committed: any[]; failPreviewAtFrom?: number; failCommittedAtFrom?: number }) {
  const ranges: Array<{ table: string; from: number; to: number; calls: Array<[string, unknown[]]> }> = []
  const from = vi.fn(() => {
    const calls: Array<[string, unknown[]]> = []
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'range') {
          return (a: number, b: number) => {
            const isCommitted = calls.some(([m, args]) => m === 'eq' && args[0] === 'status' && args[1] === 'committed')
            const table = isCommitted ? 'committed' : 'preview'
            ranges.push({ table, from: a, to: b, calls: [...calls] })
            const failAt = isCommitted ? tables.failCommittedAtFrom : tables.failPreviewAtFrom
            if (failAt === a) return Promise.resolve({ data: null, error: { code: 'XX', message: 'page failed' }, status: 500 })
            const rows = isCommitted ? tables.committed : tables.preview
            return Promise.resolve({ data: rows.slice(a, b + 1), error: null, status: 200 })
          }
        }
        return (...args: unknown[]) => { calls.push([prop, args]); return q }
      },
    })
    return q
  })
  return { admin: { from } as any, ranges }
}

const previewRow = (i: number, over: Record<string, unknown> = {}) => ({
  id: `p${String(i).padStart(5, '0')}`, source_filename: `f${i}.xls`, file_date: '2026-10-20',
  created_at: new Date(Date.parse('2026-10-01T00:00:00Z') + i * 1000).toISOString(),
  commit_started_at: null, diffStats: { recordsCreated: 1, recordsUpdated: 2 }, ...over,
})

describe('readAllUnfinishedDoc201Imports', () => {
  it('traverses a page boundary (>1000 rows), ordered created_at then id, with small columns only', async () => {
    const preview = Array.from({ length: 1205 }, (_, i) => previewRow(i))
    const { admin, ranges } = pagedAdmin({ preview, committed: [] })
    const out = await readAllUnfinishedDoc201Imports(admin)
    expect(out).toHaveLength(1205)
    expect(new Set(out.map((r) => r.importId)).size).toBe(1205)
    expect(out.every((r) => r.state === 'stopped')).toBe(true)
    const pages = ranges.filter((r) => r.table === 'preview')
    expect(pages.map((r) => [r.from, r.to])).toEqual([[0, 999], [1000, 1999]])
    const orders = pages[0].calls.filter(([m]) => m === 'order').map(([, a]) => (a as any[])[0])
    expect(orders).toEqual(['created_at', 'id'])
    const select = pages[0].calls.find(([m]) => m === 'select')![1][0] as string
    expect(select).toContain('diffStats:commit_plan->diffStats')
    expect(select).not.toContain('parsed_payload')
    expect(pages[0].calls).toContainEqual(['eq', ['status', 'preview']])
    expect(String(pages[0].calls.find(([m]) => m === 'or')![1][0])).toMatch(/^commit_plan\.not\.is\.null,commit_started_at\.gte\./)
  })

  it('throws when a later page fails (never returns a short list)', async () => {
    const preview = Array.from({ length: 1205 }, (_, i) => previewRow(i))
    const { admin } = pagedAdmin({ preview, committed: [], failPreviewAtFrom: 1000 })
    await expect(readAllUnfinishedDoc201Imports(admin)).rejects.toThrow('page failed')
  })

  it('throws when the supersession read fails (never mislabels superseded rows as stopped)', async () => {
    const { admin } = pagedAdmin({ preview: [previewRow(0)], committed: [], failCommittedAtFrom: 0 })
    await expect(readAllUnfinishedDoc201Imports(admin)).rejects.toThrow('page failed')
  })

  it('returns [] and reads no committed batches when nothing is unfinished', async () => {
    const { admin, ranges } = pagedAdmin({ preview: [], committed: [] })
    expect(await readAllUnfinishedDoc201Imports(admin)).toEqual([])
    expect(ranges.every((r) => r.table === 'preview')).toBe(true)
  })

  it('finds the superseding commit past the old 100-ref cap, reading only the small columns', async () => {
    // 150 committed batches imported after the stuck one, all with an EARLIER as-of date
    // except the OLDEST one, which a newest-first 100-row cap would have dropped.
    const committed = Array.from({ length: 150 }, (_, i) => ({
      id: `c${i}`, source_filename: `c${i}.xls`, file_date: i === 0 ? '2026-10-25' : '2026-10-01',
      imported_at: new Date(Date.parse('2026-10-10T00:00:00Z') + i * 1000).toISOString(),
    }))
    const { admin, ranges } = pagedAdmin({ preview: [previewRow(0, { file_date: '2026-10-20' })], committed })
    const out = await readAllUnfinishedDoc201Imports(admin)
    expect(out[0].state).toBe('superseded')
    expect(out[0].supersededBy).toEqual({ sourceFilename: 'c0.xls', fileDate: '2026-10-25' })
    const refCall = ranges.find((r) => r.table === 'committed')!
    expect(refCall.calls.find(([m]) => m === 'select')![1][0]).toBe('id, source_filename, file_date, imported_at')
    expect(refCall.calls).toContainEqual(['gt', ['imported_at', previewRow(0).created_at]])
    expect(refCall.calls.some(([m]) => m === 'limit')).toBe(false)
  })

  it('carries unfinishedSince through both readers', async () => {
    const claim = '2026-10-29T05:00:00.000Z'
    const rows = [previewRow(0, { commit_started_at: claim }), previewRow(1)]
    const all = await readAllUnfinishedDoc201Imports(pagedAdmin({ preview: rows, committed: [] }).admin)
    expect(all.map((r) => r.unfinishedSince)).toEqual([claim, rows[1].created_at])
    const page = await loadUnfinishedDoc201Imports(fakeAdminSeq([{ data: rows }, { data: [] }]).admin)
    expect(page.map((r) => r.unfinishedSince)).toEqual([claim, rows[1].created_at])
  })
})

describe('unfinishedAgeLabel', () => {
  const now = Date.parse('2026-10-30T12:00:00.000Z') // 8:00 PM PHT
  const ago = (ms: number) => new Date(now - ms).toISOString()
  const MIN = 60_000
  const HOUR = 60 * MIN

  it('says "just now" under a minute (and for a future instant)', () => {
    expect(unfinishedAgeLabel(ago(59_000), now)).toBe('just now')
    expect(unfinishedAgeLabel(ago(-5 * MIN), now)).toBe('just now')
  })
  it('minute / hour / day boundaries with singular and plural', () => {
    expect(unfinishedAgeLabel(ago(MIN), now)).toBe('1 minute ago')
    expect(unfinishedAgeLabel(ago(59 * MIN + 59_000), now)).toBe('59 minutes ago')
    expect(unfinishedAgeLabel(ago(HOUR), now)).toBe('1 hour ago')
    expect(unfinishedAgeLabel(ago(23 * HOUR + 59 * MIN), now)).toBe('23 hours ago')
    expect(unfinishedAgeLabel(ago(24 * HOUR), now)).toBe('1 day ago')
    expect(unfinishedAgeLabel(ago(49 * HOUR), now)).toBe('2 days ago')
  })
  it('is only the age (the row already prints the start), counted from the instant given', () => {
    // 2026-10-30T01:14:00Z = Oct 30, 9:14 AM PHT, 10 h 46 min before `now`
    expect(unfinishedAgeLabel('2026-10-30T01:14:00.000Z', now)).toBe('10 hours ago')
  })
  it('counts across PHT midnight by elapsed time, not by calendar date', () => {
    const justAfter = Date.parse('2026-10-30T16:30:00.000Z')
    expect(unfinishedAgeLabel('2026-10-30T15:59:00.000Z', justAfter)).toBe('31 minutes ago')
    expect(unfinishedAgeLabel('2026-10-30T16:00:00.000Z', justAfter)).toBe('30 minutes ago')
  })
  it('is empty for an unparseable instant', () => {
    expect(unfinishedAgeLabel('not a date', now)).toBe('')
  })
})
