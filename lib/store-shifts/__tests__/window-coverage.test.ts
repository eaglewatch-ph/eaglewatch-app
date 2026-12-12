import { describe, expect, it } from 'vitest'
import { windowFillState, backfillableShifts } from '../window-fill'
import { windowCoverage, describeCoverage, formatCoverageNote } from '../window-coverage'
import { computeManpowerRollup, type DetachmentRollupInput, type DqItem, type StoreRollup } from '../manpower-rollup'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'
import type { IdofEntry } from '@/types/master-lists'

const BLANK = { day: 'blank', night: 'blank' } as const
function store(id: string, over: Partial<StoreRollup> = {}): StoreRollup {
  // Only the fields windowCoverage reads matter; cast keeps the fixture short.
  return { id, name: id, basis: 'none', windowState: { ...BLANK }, ...over } as StoreRollup
}
function noWin(detId: string, shift: 'day' | 'night'): DqItem {
  return { detId, store: detId, region: 'NCR', shift, kind: 'idof_no_window', detail: '', saRefs: [] } as DqItem
}

describe('windowFillState', () => {
  it('classifies pairs', () => {
    expect(windowFillState('09:00:00', '21:00:00')).toBe('complete')
    expect(windowFillState('09:00:00', null)).toBe('partial')
    expect(windowFillState('', '21:00:00')).toBe('partial')
    expect(windowFillState(null, '')).toBe('blank')
  })
})

describe('backfillableShifts', () => {
  it('needs flag AND blank pair; night never on day-only', () => {
    expect(backfillableShifts({ day: true, night: true }, { day: 'blank', night: 'blank' }, false)).toEqual({ day: true, night: true })
    expect(backfillableShifts({ day: true, night: true }, { day: 'partial', night: 'blank' }, false)).toEqual({ day: false, night: true })
    expect(backfillableShifts({ day: false, night: true }, { day: 'blank', night: 'blank' }, true)).toEqual({ day: false, night: false })
  })
})

describe('windowCoverage', () => {
  const stores = [
    store('win', { basis: 'window', windowState: { day: 'complete', night: 'blank' } }),           // covered
    store('fill', { basis: 'idof' }),                                                                // authorized day, blank
    store('half', { basis: 'idof', windowState: { day: 'partial', night: 'blank' } }),               // authorized day, half-typed
    store('nightOnly', { basis: 'idof' }),                                                           // PS night-only authorization
    store('noauth', { basis: 'none' }),                                                              // nothing at all
    store('expired', { basis: 'none' }),                                                             // IDOFs expired: no DQ item
  ]
  const dq = [noWin('fill', 'day'), noWin('half', 'day'), noWin('nightOnly', 'night')]

  it('PS (day-only) sets', () => {
    const c = windowCoverage(stores, dq, { dayOnly: true })
    expect(c.total).toBe(6)
    expect(c.fullyCovered).toBe(1)
    expect([...c.fillable]).toEqual(['fill'])
    expect([...c.manual].sort()).toEqual(['half', 'nightOnly'])
    expect([...c.unauthorized].sort()).toEqual(['expired', 'noauth'])
    expect(c.problem.size).toBe(5)
  })

  it('McDo: a night-windowed store missing its authorized day window is NOT fully covered and is fillable', () => {
    const mc = [store('m1', { basis: 'window', windowState: { day: 'blank', night: 'complete' } }), store('m2', { basis: 'none' })]
    const c = windowCoverage(mc, [noWin('m1', 'day')], { dayOnly: false })
    expect(c.fullyCovered).toBe(0)
    expect([...c.fillable]).toEqual(['m1'])
    expect([...c.unauthorized]).toEqual(['m2'])     // McDo basis 'none' + no DQ item = unauthorized
  })

  it('McDo windowless but authorized is fillable, not unauthorized', () => {
    const c = windowCoverage([store('m3', { basis: 'none' })], [noWin('m3', 'day')], { dayOnly: false })
    expect([...c.fillable]).toEqual(['m3'])
    expect(c.unauthorized.size).toBe(0)
  })

  it('a windowed store with a stray non-usable flag is not a problem', () => {
    const c = windowCoverage([store('w', { basis: 'window', windowState: { day: 'complete', night: 'blank' } })], [noWin('w', 'night')], { dayOnly: true })
    expect(c.problem.size).toBe(0)
  })
})

describe('windowCoverage: day-only ignores the night pair', () => {
  it('a half-typed night pair never makes a day-only store manual; a two-shift client still does', () => {
    const half = [store('p', { basis: 'window', windowState: { day: 'complete', night: 'partial' } })]
    const dq = [noWin('p', 'day'), noWin('p', 'night')]
    expect(windowCoverage(half, dq, { dayOnly: true }).manual.size).toBe(0)
    expect([...windowCoverage(half, dq, { dayOnly: false }).manual]).toEqual(['p'])
  })
})

describe('describeCoverage', () => {
  const cov = (f: number, m: number, u: number, fullyCovered = 6, total = 71) => ({
    total, fullyCovered,
    fillable: new Set(Array.from({ length: f }, (_, i) => `f${i}`)),
    manual: new Set(Array.from({ length: m }, (_, i) => `m${i}`)),
    unauthorized: new Set(Array.from({ length: u }, (_, i) => `u${i}`)),
    problem: new Set(Array.from({ length: f + m + u }, (_, i) => `p${i}`)),
  })
  it('null when nothing is a problem', () => {
    expect(describeCoverage(cov(0, 0, 0, 114, 114), { isToday: true })).toBeNull()
  })
  it('full copy with strong-evidence count', () => {
    expect(describeCoverage(cov(59, 2, 4), { isToday: true, strongEvidence: 47 })).toEqual({
      headline: 'Scheduled fully covers 6 of 71 stores.',
      clauses: ['59 can be filled in bulk (47 with strong sound-off evidence)', '2 need a manual fix', '4 have no authorization'],
    })
  })
  it('singulars, omitted zero clauses, off-today prefix', () => {
    expect(describeCoverage(cov(1, 0, 1, 1, 3), { isToday: false })).toEqual({
      headline: 'Duty windows today: Scheduled fully covers 1 of 3 stores.',
      clauses: ['1 can be filled in bulk', '1 has no authorization'],
    })
    expect(describeCoverage(cov(0, 1, 0), { isToday: true })!.clauses).toEqual(['1 needs a manual fix'])
  })
})

describe('formatCoverageNote', () => {
  it('null stays null; otherwise headline then clauses joined by a middle dot', () => {
    expect(formatCoverageNote(null)).toBeNull()
    expect(formatCoverageNote({ headline: 'H.', clauses: ['a', 'b'] })).toBe('H. a · b')
  })
})

const REF = '2026-07-01'
function det(over: Partial<DetachmentRollupInput> & { id: string }): DetachmentRollupInput {
  return {
    name: over.id, city: null, area: 'NCR', status: 'single_post', ds_count: null, ns_count: null, start_date: null, franchise_owner: null, reliever_ratio: '5:1',
    shift_cutoff_time: null, ddo_shift_hours: null,
    duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, ...over,
  }
}
function idof(shift: 'ds' | 'ns', count = 1): IdofEntry {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  const row: Record<string, unknown> = { request_type: 'increase', post_type: 'permanent', start_date: '2020-01-01', end_date: null, hours_per_day: 12 }
  for (const d of days) { row[`${d}_ds_count`] = shift === 'ds' ? count : 0; row[`${d}_ns_count`] = shift === 'ns' ? count : 0 }
  return row as unknown as IdofEntry
}
const DAY = { duty_ds_start: '10:00:00', duty_ds_end: '22:00:00' }
const NIGHT = { duty_ns_start: '22:00:00', duty_ns_end: '06:00:00' }
// id → [detachment, its IDOF rows]
const SHAPES: Array<[DetachmentRollupInput, IdofEntry[]]> = [
  [det({ id: 'full', ...DAY }), [idof('ds')]],                                  // fully windowed
  [det({ id: 'dayWinNightBlank', ...DAY }), [idof('ds'), idof('ns')]],          // McDo: fillable night; PS: night ignored
  [det({ id: 'bothWin', ...DAY, ...NIGHT }), [idof('ds'), idof('ns')]],
  [det({ id: 'blank' }), [idof('ds')]],                                         // fillable
  [det({ id: 'half', duty_ds_start: '10:00:00' }), [idof('ds')]],              // manual
  [det({ id: 'nightOnly' }), [idof('ns')]],
  [det({ id: 'noauth' }), []],
  [det({ id: 'gone', status: 'terminated', ...DAY }), [idof('ds')]],            // never counted
]

describe.each([['PS', PS_CONFIG], ['McDo', MCDO_CONFIG]] as const)('fullyCovered invariant (%s)', (_name, config) => {
  const roll = computeManpowerRollup(
    SHAPES.map(([d]) => d),
    new Map(SHAPES.map(([d, rows]) => [d.id, rows])),
    new Map(),
    REF,
    config,
  )
  const cov = windowCoverage(roll.perStore, roll.dq, config)
  it('fullyCovered + problem = total, terminated excluded', () => {
    expect(cov.total).toBe(roll.perStore.length)
    expect(roll.perStore.map((s) => s.id)).not.toContain('gone')
    expect(cov.fullyCovered + cov.problem.size).toBe(cov.total)
  })
  it('a day-window store with an authorized blank night is a problem only for two-shift clients (day-only PS ignores it)', () => {
    // Day-only PS ignores night authorization by design (spec §1); McDo must fill the night.
    expect(cov.problem.has('dayWinNightBlank')).toBe(!config.dayOnly)
  })
})
