import { describe, it, expect, vi, afterEach } from 'vitest'

// Passthrough with a switch: the real scan never omits a candidate cell, so the "unknown cell" belt can only be
// exercised by a scan that does.
const scan = vi.hoisted(() => ({ dropCells: false }))
vi.mock('@/lib/sa-payroll/open-duty-scan', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/open-duty-scan')>()
  return {
    ...actual,
    scanOpenDuties: async (...a: Parameters<typeof actual.scanOpenDuties>) =>
      scan.dropCells ? { status: 'ok' as const, cells: new Map() } : actual.scanOpenDuties(...a),
  }
})

import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from './helpers/memory-supabase'
import { TODAY, uuid, twinRows, saWindows } from './helpers/sa-windows'
import { loadAnomalyBacklog, loadAnomalyInputs, scanAnomalyBacklog, openDutyItems, ANOMALY_LOOKBACK_PERIODS } from '@/lib/sa-payroll/open-duty-anomaly'
import { OPEN_DUTIES_PATH } from '@/lib/sa-payroll/anomaly-paths'
import { selectLookbackPeriods } from '@/lib/sa-payroll/unsubmitted-shared'
import { DEFAULT_OPEN_DUTY_WINDOW } from '@/lib/sa-payroll/open-duty-shared'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'
import type { BacklogRow } from '@/lib/sa-payroll/open-duty-backlog'

vi.spyOn(console, 'error').mockImplementation(() => {})
afterEach(() => { scan.dropCells = false })

const NOW = Date.parse('2026-08-20T04:00:00Z')
const sa = (id: string, name = id) => ({ position: 'Security Assistant', employees: { id, full_name: name, user_id: null, employee_type: 'sa', status: 'on_duty' } })
const so = (id: string, saId: string, at: string, type: 'start' | 'end') =>
  ({ id, sa_id: saId, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
// A paired duty long before every candidate window: gives the SA a first-sound-off date (no pre-data exemption) without being an open duty.
const ANCHOR = [so('a0', 'sa-1', '2025-01-02T00:00:00Z', 'start'), so('a1', 'sa-1', '2025-01-02T12:00:00Z', 'end')]
const dmc = (over: Record<string, unknown>) => ({
  id: 'dmc-1', sa_id: 'sa-1', period_start: '2026-05-16', period_end: '2026-05-31',
  review_status: 'pending', submitted_at: '2026-06-02T00:00:00Z', reviewed_at: null, ...over,
})
const tables = (soundoffs: Record<string, unknown>[] = [], dmcs: Record<string, unknown>[] = [], anchor = ANCHOR) => ({
  detachment_supervisors: [sa('sa-1', 'Claro')],
  payroll_periods: twinRows(14),
  v_sa_payroll_dmc_rows: dmcs,
  sa_soundoffs: [...anchor, ...soundoffs],
})
const run = (t: ReturnType<typeof tables>, fail: InjectedFailure[] = [], nowMs = NOW) => {
  const m = memorySupabase(t, { fail })
  return loadAnomalyBacklog(m.client, { today: TODAY, nowMs }).then((r) => ({ r, calls: m.calls }))
}
const okOf = async (...a: Parameters<typeof run>) => {
  const { r } = await run(...a)
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}`)
  return r
}
const rowsOf = async (...a: Parameters<typeof run>) => (await okOf(...a)).rows
const scanWindowRead = (f: { filters: Array<[string, unknown[]]> }) => f.filters.some(([op]) => op === 'lt') // only the scan's window read uses lt

describe('loadAnomalyInputs + scanAnomalyBacklog (the two steps loadAnomalyBacklog is made of)', () => {
  const MAY = () => tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')])
  it('step 1 reads the inputs and picks the candidates WITHOUT scanning (no sound-off window read yet)', async () => {
    const m = memorySupabase(MAY())
    const step1 = await loadAnomalyInputs(m.client, { today: TODAY })
    if (step1.status !== 'ok') throw new Error('expected ok')
    expect(step1.candidates.length).toBeGreaterThan(0)
    expect(m.calls.some((c) => c.table === 'sa_soundoffs' && scanWindowRead(c))).toBe(false)
  })
  it('the two steps in sequence give exactly loadAnomalyBacklog\'s answer', async () => {
    const whole = await loadAnomalyBacklog(memorySupabase(MAY()).client, { today: TODAY, nowMs: NOW })
    const m = memorySupabase(MAY())
    const step1 = await loadAnomalyInputs(m.client, { today: TODAY })
    if (step1.status !== 'ok') throw new Error('expected ok')
    expect(await scanAnomalyBacklog(m.client, { inputs: step1.inputs, candidates: step1.candidates, nowMs: NOW })).toEqual(whole)
  })
  it('step 1 passes unavailable / empty through (so the caller starts nothing else), step 2 reports an unavailable scan', async () => {
    expect(await loadAnomalyInputs(memorySupabase(MAY(), { fail: [{ table: 'payroll_periods' }] }).client, { today: TODAY })).toEqual({ status: 'unavailable' })
    expect(await loadAnomalyInputs(memorySupabase({ ...MAY(), detachment_supervisors: [] }).client, { today: TODAY })).toEqual({ status: 'empty' })
    const m = memorySupabase(MAY(), { fail: [{ table: 'sa_soundoffs', when: scanWindowRead }] })
    const step1 = await loadAnomalyInputs(m.client, { today: TODAY })
    if (step1.status !== 'ok') throw new Error('expected ok')
    expect(await scanAnomalyBacklog(m.client, { inputs: step1.inputs, candidates: step1.candidates, nowMs: NOW })).toEqual({ status: 'unavailable' })
  })
})

describe('loadAnomalyBacklog', () => {
  it('a May open duty is caught (the case the current-period-only rule never surfaced)', async () => {
    const rows = await rowsOf(tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')]))
    expect(rows.map((r) => [r.soundoffId, r.kind, r.periods.map((p) => p.periodCode)])).toEqual([['may-end', 'orphan_end', ['c6']]])
  })

  it('the lookback is 12 finished periods: the 12th is caught, the 13th is not', async () => {
    const rows = await rowsOf(tables([
      so('p12', 'sa-1', '2026-02-20T02:00:00Z', 'end'),   // k=12: Feb 16-28
      so('p13', 'sa-1', '2026-02-05T02:00:00Z', 'end'),   // k=13: Feb 1-15
    ]))
    expect(rows.map((r) => r.soundoffId)).toEqual(['p12'])
  })

  it('CANDIDATES are exactly {current} ∪ selectLookbackPeriods, minus submitted/decided and pre-data cells (not just inputs.periods)', async () => {
    const codes = (r: Awaited<ReturnType<typeof okOf>>) => r.candidates.map((c) => c.period.period_code).sort()
    const lookback = selectLookbackPeriods(saWindows(14), TODAY).map((p) => p.period_code)   // c1..c12
    expect(ANOMALY_LOOKBACK_PERIODS).toBe(12)
    // nothing submitted, nothing pre-data
    expect(codes(await okOf(tables()))).toEqual(['c0', ...lookback].sort())
    // k=6 (May 16-31) approved on a DMC → not a candidate
    expect(codes(await okOf(tables([], [dmc({ review_status: 'approved' })])))).toEqual(['c0', ...lookback].filter((c) => c !== 'c6').sort())
    // first sound-off ever on Aug 3 → everything older is pre-data → only c0 and c1 remain
    expect(codes(await okOf(tables([so('first', 'sa-1', '2026-08-03T02:00:00Z', 'end')], [], [])))).toEqual(['c0', 'c1'])
  })

  it('the current period is included while draft/missing', async () => {
    const rows = await rowsOf(tables([so('cur', 'sa-1', '2026-08-17T02:00:00Z', 'end')]))
    expect(rows.map((r) => [r.soundoffId, r.periods[0].periodCode])).toEqual([['cur', 'c0']])
  })

  it('a SUBMITTED current period is excluded (same twin-window precedence as PR 2)', async () => {
    const rows = await rowsOf(tables(
      [so('cur', 'sa-1', '2026-08-17T02:00:00Z', 'end')],
      [dmc({ period_start: '2026-08-16', period_end: '2026-08-31', submitted_at: '2026-08-19T00:00:00Z' })],
    ))
    expect(rows).toEqual([])
  })

  it('a period submitted on the NON-canonical twin row is skipped (matched by window, never by period id)', async () => {
    // The queue-view row hangs off the batch-1 twin (uuid(106)); the canonical k=6 row is uuid(6). Both share the window.
    const rows = await rowsOf(tables(
      [so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')],
      [dmc({ id: 'dmc-on-twin', payroll_period_id: uuid(106) })],
    ))
    expect(rows).toEqual([])
  })

  it('an approved period is skipped; a DRAFT row (submitted_at null) is still owed', async () => {
    const approved = await rowsOf(tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')], [dmc({ review_status: 'approved' })]))
    expect(approved).toEqual([])
    const draft = await rowsOf(tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')], [dmc({ submitted_at: null })]))
    expect(draft.map((r) => r.soundoffId)).toEqual(['may-end'])
  })

  it('pre-data periods are skipped AND never scanned', async () => {
    const { r, calls } = await run(tables([so('first', 'sa-1', '2026-08-03T02:00:00Z', 'end')], [], []))
    if (r.status !== 'ok') throw new Error('expected ok')
    expect(r.rows.map((x) => x.soundoffId)).toEqual(['first'])
    expect(r.inputs.cells.filter((c) => c.preData).length).toBeGreaterThan(5)
    const scanReads = calls.filter((c) => c.table === 'sa_soundoffs' && scanWindowRead(c))
    const gte = scanReads[0].filters.find(([op]) => op === 'gte')![1][1]
    expect(gte).toBe(saFetchBounds('2026-08-01', '2026-08-31').startIso)   // the k=1 cell's pad, not the 12th period's
  })

  it('on duty now is not an open duty: a Start 3h old is ignored, 25h old is an open duty', async () => {
    const start = so('on', 'sa-1', '2026-08-20T01:00:00Z', 'start')
    expect(await rowsOf(tables([start]))).toEqual([])
    const later = await okOf(tables([start]), [], Date.parse('2026-08-21T02:00:00Z'))
    expect(later.rows.map((x) => x.soundoffId)).toEqual(['on'])
  })

  it('unavailable: a failed scan read is unavailable, never an empty ok', async () => {
    const { r } = await run(tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')]), [{ table: 'sa_soundoffs', when: scanWindowRead }])
    expect(r).toEqual({ status: 'unavailable' })
  })

  it('unavailable: a failed INPUT read (periods / DMC rows / roster / first-sound-off anchor) is unavailable, not "nothing owed"', async () => {
    for (const table of ['payroll_periods', 'v_sa_payroll_dmc_rows', 'detachment_supervisors']) {
      expect((await run(tables(), [{ table }])).r).toEqual({ status: 'unavailable' })
    }
    expect((await run(tables(), [FIRST_SOUNDOFF_FAILS])).r).toEqual({ status: 'unavailable' })
  })

  it('unavailable: ANY candidate cell the scan returned nothing for is unknown, so the whole answer is unavailable (never a clean ok)', async () => {
    scan.dropCells = true
    expect((await run(tables([so('may-end', 'sa-1', '2026-05-20T02:00:00Z', 'end')]))).r).toEqual({ status: 'unavailable' })
  })

  it('genuinely empty (no roster) is `empty`, distinct from unavailable', async () => {
    expect((await run({ ...tables(), detachment_supervisors: [] })).r).toEqual({ status: 'empty' })
  })

  it('the card looks back exactly as far as the tab shows by default (an item link lands on a view containing its periods)', () => {
    expect(DEFAULT_OPEN_DUTY_WINDOW).toBe(ANOMALY_LOOKBACK_PERIODS)
  })
})

const row = (id: string, saId: string, periods: Array<[code: string, start: string]>): BacklogRow => ({
  soundoffId: id, saId, kind: 'orphan_end', at: '2026-05-20T02:00:00Z', workDate: '2026-05-20',
  periods: periods.map(([periodCode, periodStart]) => ({ periodId: `id-${periodCode}`, periodCode, periodStart, periodEnd: periodStart, status: 'draft' as const, dmcId: null })),
  partnerAt: null,
})
const names = new Map([['sa-1', 'Claro'], ['sa-2', 'Dela Cruz']])

describe('openDutyItems', () => {
  it('one item per SA, deduped per sound-off: "3 open sound-offs: 0926 ×2, 1026 ×1" (oldest period first)', () => {
    const items = openDutyItems([
      row('s3', 'sa-1', [['1026', '2026-05-16']]),
      row('s1', 'sa-1', [['0926', '2026-05-01']]),
      row('s2', 'sa-1', [['0926', '2026-05-01']]),
    ], names)
    expect(items).toEqual([{
      id: 'sa-1', name: 'Claro', subText: '3 open sound-offs: 0926 ×2, 1026 ×1',
      href: `${OPEN_DUTIES_PATH}?sa=sa-1`, severity: 'danger',
    }])
  })
  it('singular wording; ordered most open first, then by name, with an UNKNOWN SA always last (explicit, not localeCompare luck)', () => {
    const items = openDutyItems([row('a', 'sa-2', [['0926', '2026-05-01']]), row('b', 'sa-1', [['0926', '2026-05-01']]), row('c', 'sa-1', [['1026', '2026-05-16']]), row('d', 'sa-9', [['1026', '2026-05-16']])], names)
    expect(items.map((i) => [i.name, i.subText])).toEqual([
      ['Claro', '2 open sound-offs: 0926 ×1, 1026 ×1'],
      ['Dela Cruz', '1 open sound-off: 0926 ×1'],
      ['(unknown SA)', '1 open sound-off: 1026 ×1'],
    ])
  })
  it('most open first beats alphabetical: the SA with more open sound-offs sorts first even when their name is later', () => {
    const items = openDutyItems([
      row('a', 'sa-1', [['0926', '2026-05-01']]),
      row('b', 'sa-2', [['0926', '2026-05-01']]),
      row('c', 'sa-2', [['0926', '2026-05-01']]),
    ], names)
    expect(items.map((i) => [i.name, i.subText])).toEqual([
      ['Dela Cruz', '2 open sound-offs: 0926 ×2'],
      ['Claro', '1 open sound-off: 0926 ×1'],
    ])
  })
  it('a sound-off spanning two periods counts in each (the ×n can exceed the sound-off count)', () => {
    const items = openDutyItems([row('s1', 'sa-1', [['1026', '2026-05-16'], ['0926', '2026-05-01']])], names)
    expect(items.map((i) => i.subText)).toEqual(['1 open sound-off: 0926 ×1, 1026 ×1'])
  })
  it('equal display names fall back to the SA id, whatever order the rows arrive in', () => {
    const mk = (order: string[]) => openDutyItems(order.map((id) => row('s-' + id, id, [['0926', '2026-05-01']])), names).map((i) => i.id)
    expect(mk(['sa-9', 'sa-8'])).toEqual(['sa-8', 'sa-9'])
    expect(mk(['sa-8', 'sa-9'])).toEqual(['sa-8', 'sa-9'])
  })
  it('no rows → no items', () => { expect(openDutyItems([], names)).toEqual([]) })
})
