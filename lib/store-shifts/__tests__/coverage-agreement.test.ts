import { describe, expect, it } from 'vitest'
import { buildDqFixContext } from '../load-dq-fix-context'
import { windowCoverage } from '../window-coverage'
import { windowFillState } from '../window-fill'
import { filterPsStores, DEFAULT_PS_FILTERS } from '../ps-store-filters'
import { filterStores, DEFAULT_STORE_FILTERS } from '../store-filters'
import type { DqItem, StoreRollup } from '../manpower-rollup'

// The three readers of "which stores lack a duty window" — the coverage note
// (windowCoverage), the Fix dialog (buildDqFixContext.backfill) and the
// `nowindow=1` store filter — must name the same stores (spec §2.2).
const TODAY = '2026-10-05'
const DAILY = (n: number) => ({ mon: n, tue: n, wed: n, thu: n, fri: n, sat: n, sun: n })
function idof(detachment_id: string, p: { ds?: number; ns?: number }) {
  const ds = DAILY(p.ds ?? 0), ns = DAILY(p.ns ?? 0)
  return {
    id: `${detachment_id}-i`, detachment_id, request_type: 'increase', post_type: 'permanent', shift: 'day',
    start_date: '2026-04-15', end_date: null, hours_per_day: 12, holiday_count: null,
    mon_ds_count: ds.mon, tue_ds_count: ds.tue, wed_ds_count: ds.wed, thu_ds_count: ds.thu, fri_ds_count: ds.fri, sat_ds_count: ds.sat, sun_ds_count: ds.sun,
    mon_ns_count: ns.mon, tue_ns_count: ns.tue, wed_ns_count: ns.wed, thu_ns_count: ns.thu, fri_ns_count: ns.fri, sat_ns_count: ns.sat, sun_ns_count: ns.sun,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}
type Win = { duty_ds_start: string | null; duty_ds_end: string | null; duty_ns_start: string | null; duty_ns_end: string | null }
const NONE: Win = { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }

// The five Review-Focus shapes plus a fully windowed store.
const SHAPES: Array<{ id: string; basis: StoreRollup['basis']; win: Win; idof: { ds?: number; ns?: number } | null; flags: Array<'day' | 'night'> }> = [
  { id: 'win', basis: 'window', win: { ...NONE, duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }, idof: { ds: 1 }, flags: [] },
  { id: 'fill', basis: 'idof', win: NONE, idof: { ds: 1, ns: 1 }, flags: ['day', 'night'] },
  { id: 'half', basis: 'idof', win: { ...NONE, duty_ds_start: '06:00:00' }, idof: { ds: 1 }, flags: ['day'] },
  { id: 'nightOnly', basis: 'idof', win: NONE, idof: { ns: 1 }, flags: ['night'] },
  { id: 'noauth', basis: 'none', win: NONE, idof: null, flags: [] },
  { id: 'expired', basis: 'none', win: NONE, idof: null, flags: [] },
]

function build() {
  const stores = SHAPES.map((s) => ({
    id: s.id, name: s.id, region: 'NCR', brand: null, city: null, saRefs: [], basis: s.basis,
    windowState: { day: windowFillState(s.win.duty_ds_start, s.win.duty_ds_end), night: windowFillState(s.win.duty_ns_start, s.win.duty_ns_end) },
  }) as unknown as StoreRollup)
  const dq: DqItem[] = SHAPES.flatMap((s) => s.flags.map((shift) => ({ detId: s.id, store: s.id, region: 'NCR', shift, kind: 'idof_no_window', detail: '', saRefs: [] }) as DqItem))
  const dets = SHAPES.map((s) => ({ id: s.id, name: s.id, status: 'single_post', ds_count: null, ns_count: null, start_date: null, ...s.win, shift_cutoff_time: null }))
  const idofs = SHAPES.flatMap((s) => (s.idof ? [idof(s.id, s.idof)] : []))
  return { stores, dq, dets, idofs }
}

describe.each([true, false])('coverage agreement (dayOnly=%s)', (dayOnly) => {
  it('note, dialog and filter name the same stores', () => {
    const { stores, dq, dets, idofs } = build()
    const cov = windowCoverage(stores, dq, { dayOnly })
    const ctx = buildDqFixContext({ dq, dets, idofs, slots: [], soundoffs: [], today: TODAY, dashboardPath: '/x', dayOnly })

    const dialog = Object.values(ctx.backfill).filter((b) => b.missing.day || (!dayOnly && b.missing.night)).map((b) => b.detId)
    expect(dialog.sort()).toEqual([...cov.fillable].sort())
    expect(cov.fillable.size).toBeGreaterThan(0)

    const ps = filterPsStores(stores, { ...DEFAULT_PS_FILTERS, noWindowOnly: true }, cov.problem).map((s) => s.id)
    expect(ps).toEqual([...cov.problem].sort((a, b) => stores.findIndex((s) => s.id === a) - stores.findIndex((s) => s.id === b)))
    const mc = filterStores(stores, dq, { ...DEFAULT_STORE_FILTERS, noWindowOnly: true }, cov.problem).map((s) => s.id)
    expect(mc).toEqual(ps)
    expect(ps).not.toContain('win')
  })
})
