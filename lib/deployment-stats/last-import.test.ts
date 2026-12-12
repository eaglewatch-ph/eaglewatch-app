import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => { throw new Error('the loader must use the client it is given') }) }))
import { loadLastImport, lastImportSummary } from './last-import'
import { addDaysPHT, eachDayPHT } from '@/lib/datetime/pht'
import type { ImportStateRow } from './types'

// Synthetic data only. TODAY 2026-11-10 → yesterday 2026-11-09, strip window 2026-10-06 … 2026-11-09 (35 days).
const TODAY = '2026-11-10'
const YESTERDAY = '2026-11-09'
const WINDOW_START = '2026-10-06'

const covered = (day: string, extra: Partial<ImportStateRow> = {}): ImportStateRow => ({
  day, awaiting: false, run_day: '2026-11-06', window_start: '2026-10-30', batch_events: 72, batch_returns: 41,
  window_end: '2026-11-05', first_run_day: '2026-11-06', ...extra,
})
const waiting = (day: string): ImportStateRow => ({
  day, awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null,
})
/** One row per day of the window: days in `awaiting` wait, the rest are covered by the sheet of 5 Nov (run 6 Nov). */
function windowRows(awaiting: string[], extra: Partial<ImportStateRow> = {}): ImportStateRow[] {
  return eachDayPHT(WINDOW_START, YESTERDAY).map((d) => (awaiting.includes(d) ? waiting(d) : covered(d, extra)))
}

describe('lastImportSummary', () => {
  it('covered tail: the last 4 days await', () => {
    const s = lastImportSummary(windowRows(['2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09']), TODAY)
    expect(s).toEqual({
      runDay: '2026-11-06',
      windowEnd: '2026-11-05',
      coveredThrough: '2026-11-05',
      awaitingDays: 4,
      text: 'Last roster import: sheet of 5 Nov, imported 6 Nov · covered through 5 Nov · 4 days awaiting',
      changesHref: '/dashboard/admin/deployment/guard-movement?from=2026-11-06&to=2026-11-06',
    })
  })

  it('one awaiting day is singular', () => {
    expect(lastImportSummary(windowRows([YESTERDAY]), TODAY)?.text).toBe(
      'Last roster import: sheet of 5 Nov, imported 6 Nov · covered through 8 Nov · 1 day awaiting',
    )
  })

  it('internal gap: coveredThrough stops before the gap and the gap counts as awaiting (the covered.test.ts fixture)', () => {
    // covered.test.ts: coveredPrefixThrough(D0, D4, awaiting {D1}) is D0 even though D2..D4 are covered.
    const s = lastImportSummary(windowRows(['2026-10-20']), TODAY)
    expect(s?.coveredThrough).toBe('2026-10-19')
    expect(s?.awaitingDays).toBe(1)
    expect(s?.text).toContain('covered through 19 Oct')
    expect(s?.text).toContain('1 day awaiting')
    expect(s?.text).not.toContain('nothing awaiting')
  })

  it('everything covered: "nothing awaiting", covered through yesterday', () => {
    const s = lastImportSummary(windowRows([]), TODAY)
    expect(s?.coveredThrough).toBe(YESTERDAY)
    expect(s?.awaitingDays).toBe(0)
    expect(s?.text).toBe('Last roster import: sheet of 5 Nov, imported 6 Nov · covered through 9 Nov · nothing awaiting')
  })

  it('the window start awaits although later days are covered: coveredThrough null, text drops "covered through"', () => {
    const s = lastImportSummary(windowRows([WINDOW_START]), TODAY)
    expect(s?.coveredThrough).toBeNull()
    expect(s?.awaitingDays).toBe(1)
    expect(s?.text).toBe('Last roster import: sheet of 5 Nov, imported 6 Nov · 1 day awaiting')
    expect(s?.text).not.toContain('covered through')
  })

  it('no covered day in the 35 days: null', () => {
    expect(lastImportSummary(eachDayPHT(WINDOW_START, YESTERDAY).map(waiting), TODAY)).toBeNull()
  })

  it('no import-state rows (non-admin viewer, pre-floor database): null', () => {
    expect(lastImportSummary([], TODAY)).toBeNull()
  })

  it('ignores rows outside the window (older than 35 days, or today)', () => {
    const outside = [covered(addDaysPHT(WINDOW_START, -1)), covered(TODAY)]
    expect(lastImportSummary(outside, TODAY)).toBeNull()
  })

  it('run day == window end: no ", imported …"', () => {
    const s = lastImportSummary(windowRows([], { run_day: '2026-11-05', window_end: '2026-11-05', first_run_day: '2026-11-05' }), TODAY)
    expect(s?.text).toBe('Last roster import: sheet of 5 Nov · covered through 9 Nov · nothing awaiting')
    expect(s?.changesHref).toBe('/dashboard/admin/deployment/guard-movement?from=2026-11-05&to=2026-11-05')
  })

  it('old schema (no window_end): the window ends on the run day', () => {
    const s = lastImportSummary(windowRows([], { window_end: null, first_run_day: null }), TODAY)
    expect(s?.windowEnd).toBe('2026-11-06')
    expect(s?.text).toBe('Last roster import: sheet of 6 Nov · covered through 9 Nov · nothing awaiting')
  })

  it('names the LATEST import when the window holds two', () => {
    const older = eachDayPHT(WINDOW_START, '2026-10-29').map((d) =>
      covered(d, { run_day: '2026-10-30', window_end: '2026-10-29', first_run_day: '2026-10-30' }))
    const newer = eachDayPHT('2026-10-30', YESTERDAY).map((d) => covered(d))
    const s = lastImportSummary([...older, ...newer], TODAY)
    expect(s?.windowEnd).toBe('2026-11-05')
    expect(s?.runDay).toBe('2026-11-06')
  })
})

describe('loadLastImport', () => {
  const calls: Array<{ table: string; cols: string; gte: string; lte: string }> = []
  let outcomes: Array<{ data: unknown; error: unknown }>
  const client = {
    from: (table: string) => ({
      select: (cols: string) => {
        const rec = { table, cols, gte: '', lte: '' }
        calls.push(rec)
        const q = {
          gte: (_c: string, v: string) => { rec.gte = v; return q },
          lte: (_c: string, v: string) => { rec.lte = v; return Promise.resolve(outcomes.shift()) },
        }
        return q
      },
    }),
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = client as any
  let errSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    calls.length = 0
    outcomes = []
    vi.restoreAllMocks()
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('reads the 35-day window with the client it is given and summarises it', async () => {
    outcomes.push({ data: windowRows(['2026-11-09']), error: null })
    const s = await loadLastImport(TODAY, sb)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ table: 'deployment_stat_import_state', gte: WINDOW_START, lte: YESTERDAY })
    expect(s?.coveredThrough).toBe('2026-11-08')
  })

  it('coerces PostgREST numeric strings in the batch columns', async () => {
    outcomes.push({ data: windowRows([]).map((r) => ({ ...r, batch_events: '72', batch_returns: '41' })), error: null })
    expect((await loadLastImport(TODAY, sb))?.runDay).toBe('2026-11-06')
  })

  it('returns null and logs a constant message on .error (no error text, no ids)', async () => {
    outcomes.push({ data: null, error: { code: '57014', message: 'canceling statement for guard@example.com' } })
    expect(await loadLastImport(TODAY, sb)).toBeNull()
    expect(errSpy).toHaveBeenCalledTimes(1)
    expect(errSpy).toHaveBeenCalledWith('[last-import] read failed')
    expect(JSON.stringify(errSpy.mock.calls)).not.toContain('guard@example.com')
  })

  it('a database without the table yet: null, quietly', async () => {
    outcomes.push({ data: null, error: { code: '42P01', message: 'relation does not exist' } })
    expect(await loadLastImport(TODAY, sb)).toBeNull()
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('a database without the window columns: reads again without them', async () => {
    outcomes.push({ data: null, error: { code: '42703', message: 'column does not exist' } })
    outcomes.push({ data: windowRows([], { window_end: undefined, first_run_day: undefined }), error: null })
    const s = await loadLastImport(TODAY, sb)
    expect(calls).toHaveLength(2)
    expect(calls[0].cols).toContain('window_end')
    expect(calls[1].cols).not.toContain('window_end')
    expect(s?.windowEnd).toBe('2026-11-06')
  })

  it('returns null when the read throws (never blocks a tab)', async () => {
    const boom = { from: () => { throw new Error('network') } }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await loadLastImport(TODAY, boom as any)).toBeNull()
    expect(errSpy).toHaveBeenCalledWith('[last-import] read failed')
  })
})
