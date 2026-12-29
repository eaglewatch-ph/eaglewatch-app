import { describe, it, expect } from 'vitest'
import { authorizedGdsForDate, authorizedGdsForDateWithTemp, authorizedHoursForDate, hasLiveRequirement, requiredGuardsForDate, idofCoversStore, idofSourceForDate, requiredGuardsForStore, shiftHasPost, shiftHasPostForStore, staticGdsWithTemp, darAuthorizedForDate, countLedgerForStore, isSavedCountStandIn, expectedShiftWindows, idofRatesForShift, idofRowsForShift, driftSummary, collectDriftingStores, dutyTimeForBranch } from './duty-utils'
import { distinctIdofHours } from '@/lib/store-shifts/idof-basis'
import type { IdofEntry } from '@/types/master-lists'

// Mirror of the fixture builder in lib/detachments/coverage.test.ts —
// authorizedGdsForDate reads the PER-SHIFT per-DOW columns (mon_ds_count /
// mon_ns_count …); the legacy mon_count columns and the row `shift` field are
// not read. One row carries BOTH shifts.
function idof(partial: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'x', detachment_id: 'd', start_date: '2026-01-01', end_date: null,
    request_type: 'increase', post_type: 'permanent', shift: 'day',
    sun_count: 0, mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0,
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...partial,
  } as unknown as IdofEntry
}

// Set every DS day-of-week count to `n` (a store staffed the same every day).
const everyDayDs = (n: number) => ({
  sun_ds_count: n, mon_ds_count: n, tue_ds_count: n, wed_ds_count: n,
  thu_ds_count: n, fri_ds_count: n, sat_ds_count: n,
})

// Every dual-shift IDOF the form produces is stamped shift:'day' — see
// app/dashboard/admin/clients/detachments/[id]/idofs/actions.ts:63
//   const legacyShift = nsTotal > 0 && dsTotal === 0 ? 'night' : 'day'
// so the label routinely contradicts the counts and the counts are what is
// true. These pin that: adding a `shift` predicate to authorizedGdsForDate
// would fail here BEFORE it reached sound-off compliance, the DMC pivot,
// fill-rate or the supervisor allowance computation, all of which read it.
// The SQL twin idof_authorized_permanent carried exactly that predicate and
// contradicted the review panel until 20260918140000.
describe('authorizedGdsForDate ignores the vestigial shift label', () => {
  const monday = '2026-09-21'
  const everyDayNs = (n: number) => ({
    sun_ns_count: n, mon_ns_count: n, tue_ns_count: n, wed_ns_count: n,
    thu_ns_count: n, fri_ns_count: n, sat_ns_count: n,
  })

  it('counts the night guards on a dual-shift row stamped day', () => {
    const rows = [idof({ shift: 'day', ...everyDayDs(3), ...everyDayNs(2) })]
    expect(authorizedGdsForDate(rows, monday, 'day', 'permanent')).toBe(3)
    // 0 here would mean the label won over the counts.
    expect(authorizedGdsForDate(rows, monday, 'night', 'permanent')).toBe(2)
  })

  it('counts a night-only row stamped day', () => {
    // The McDo SJDM Mulawin shape: 0 DS, 7 NS, labelled 'day'.
    const rows = [idof({ shift: 'day', ...everyDayNs(7) })]
    expect(authorizedGdsForDate(rows, monday, 'night', 'permanent')).toBe(7)
    expect(authorizedGdsForDate(rows, monday, 'day', 'permanent')).toBe(0)
  })

  it('applies a decrease stamped day to the night counts it carries', () => {
    // The Aldea Grove shape, and the direction that TIGHTENS: an honest night
    // increase of 4, reduced by 2 on a dual-shift row the form stamped 'day'.
    // Reading the label would report 4 and over-authorise the site.
    const rows = [
      idof({ shift: 'night', request_type: 'increase', ...everyDayNs(4) }),
      idof({ shift: 'day', request_type: 'decrease', ...everyDayDs(1), ...everyDayNs(2) }),
    ]
    expect(authorizedGdsForDate(rows, monday, 'night', 'permanent')).toBe(2)
  })
})

describe('hasLiveRequirement', () => {
  const ref = '2026-06-19' // a Friday — the date the live bug was reported on

  it('is false when there are no IDOF rows', () => {
    expect(hasLiveRequirement([], ref)).toBe(false)
  })

  it('is true for a plain increase (1 guard/day all week)', () => {
    expect(hasLiveRequirement([idof({ request_type: 'increase', ...everyDayDs(1) })], ref)).toBe(true)
  })

  it('is FALSE when an equal decrease nets the ledger to zero on every day', () => {
    // The actual bug: an IDOF reduction is a NEW `decrease` row, not a delete.
    // Both rows exist but the store is no longer staffed → it must be hidden.
    const rows = [
      idof({ id: 'inc', request_type: 'increase', start_date: '2026-04-15', ...everyDayDs(1) }),
      idof({ id: 'dec', request_type: 'decrease', start_date: '2026-06-02', ...everyDayDs(1) }),
    ]
    expect(hasLiveRequirement(rows, ref)).toBe(false)
  })

  it('is true when the decrease has not taken effect yet (future start_date)', () => {
    const rows = [
      idof({ id: 'inc', request_type: 'increase', start_date: '2026-04-15', ...everyDayDs(1) }),
      idof({ id: 'dec', request_type: 'decrease', start_date: '2026-12-01', ...everyDayDs(1) }),
    ]
    expect(hasLiveRequirement(rows, ref)).toBe(true)
  })

  it('keeps a store visible all week even if it is unstaffed on some days', () => {
    // Staffed only Monday — must still read "live" when viewed on a Friday so
    // it does not flicker out on its zero days.
    expect(hasLiveRequirement([idof({ request_type: 'increase', mon_ds_count: 1 })], ref)).toBe(true)
  })

  it('counts temporary (augmentation) posts as a live requirement', () => {
    expect(hasLiveRequirement([idof({ post_type: 'temporary', request_type: 'increase', ...everyDayDs(1) })], ref)).toBe(true)
  })

  it('respects the validity window — an expired increase is not live', () => {
    expect(hasLiveRequirement(
      [idof({ request_type: 'increase', start_date: '2026-01-01', end_date: '2026-03-01', ...everyDayDs(1) })],
      ref,
    )).toBe(false)
  })

  it('counts a night-shift-only requirement', () => {
    expect(hasLiveRequirement([idof({ request_type: 'increase', sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1 })], ref)).toBe(true)
  })
})

import { driftTipText } from './duty-utils'

describe('driftTipText', () => {
  it('formats the canonical single-rate tooltip', () => {
    expect(driftTipText(10, [12])).toBe('Duty window 10h ≠ authorized IDOF 12h')
  })
  it('lists every distinct rate for a mixed-rate shift', () => {
    expect(driftTipText(12, [8, 12])).toBe('Duty window 12h ≠ authorized IDOF 8h, 12h')
  })
  it('renders half-hours', () => {
    expect(driftTipText(10.5, [10])).toBe('Duty window 10.5h ≠ authorized IDOF 10h')
  })
})

const monday = '2026-06-01' // 2026-06-01 is a Monday

describe('authorizedGdsForDateWithTemp', () => {
  it('permanent matches authorizedGdsForDate when there is no temporary line', () => {
    const rows = [idof({ post_type: 'permanent', ...everyDayDs(3) })]
    const r = authorizedGdsForDateWithTemp(rows, monday, 'day')
    expect(r).toEqual({ permanent: 3, temporary: 0, effective: 3 })
    expect(r.permanent).toBe(authorizedGdsForDate(rows, monday, 'day', 'permanent'))
  })

  it('augmentation (temporary increase) adds on top of the permanent baseline', () => {
    const rows = [
      idof({ post_type: 'permanent', ...everyDayDs(3) }),
      idof({ post_type: 'temporary', request_type: 'increase', ...everyDayDs(1) }),
    ]
    expect(authorizedGdsForDateWithTemp(rows, monday, 'day')).toEqual({ permanent: 3, temporary: 1, effective: 4 })
  })

  it('a temporary reduction subtracts but never pushes effective below zero', () => {
    const rows = [
      idof({ post_type: 'permanent', ...everyDayDs(3) }),
      idof({ post_type: 'temporary', request_type: 'decrease', ...everyDayDs(5) }), // bigger than permanent
    ]
    const r = authorizedGdsForDateWithTemp(rows, monday, 'day')
    expect(r.permanent).toBe(3) // billed/permanent unchanged
    expect(r.effective).toBe(0) // floors at 0, never negative
    expect(r.temporary).toBe(-3) // delta bottoms out at −permanent
  })

  it('a smaller temporary reduction nets normally', () => {
    const rows = [
      idof({ post_type: 'permanent', ...everyDayDs(5) }),
      idof({ post_type: 'temporary', request_type: 'decrease', ...everyDayDs(2) }),
    ]
    expect(authorizedGdsForDateWithTemp(rows, monday, 'day')).toEqual({ permanent: 5, temporary: -2, effective: 3 })
  })

  it('overlapping temporary increase + decrease lines net to their signed sum', () => {
    const rows = [
      idof({ post_type: 'permanent', ...everyDayDs(3) }),
      idof({ post_type: 'temporary', request_type: 'increase', ...everyDayDs(2) }),
      idof({ post_type: 'temporary', request_type: 'decrease', ...everyDayDs(2) }),
    ]
    expect(authorizedGdsForDateWithTemp(rows, monday, 'day')).toEqual({ permanent: 3, temporary: 0, effective: 3 })
  })

  it('respects an end-dated temporary line — no contribution once it lapses', () => {
    const rows = [
      idof({ post_type: 'permanent', ...everyDayDs(3) }),
      idof({ post_type: 'temporary', request_type: 'increase', start_date: '2026-05-01', end_date: '2026-05-31', ...everyDayDs(2) }),
    ]
    expect(authorizedGdsForDateWithTemp(rows, monday, 'day')).toEqual({ permanent: 3, temporary: 0, effective: 3 })
  })
})

// Per-branch "required" on the stores master list comes from the IDOF
// (CLAUDE.md invariant #3), never the legacy static detachments.ds_count/ns_count.
describe('requiredGuardsForDate', () => {
  const nsEveryDay = (n: number) => ({
    sun_ns_count: n, mon_ns_count: n, tue_ns_count: n, wed_ns_count: n,
    thu_ns_count: n, fri_ns_count: n, sat_ns_count: n,
  })

  it('NS-only IDOF (0 DS / 1 NS permanent increase) requires 1', () => {
    expect(requiredGuardsForDate([idof({ ...nsEveryDay(1) })], monday)).toBe(1)
  })

  it('a temporary augmentation adds on top of the permanent post', () => {
    const rows = [
      idof({ post_type: 'permanent', ...nsEveryDay(1) }),
      idof({ post_type: 'temporary', start_date: '2026-05-01', end_date: '2026-12-31', ...everyDayDs(2) }),
    ]
    expect(requiredGuardsForDate(rows, monday)).toBe(3)
  })

  it('no IDOF requires 0', () => {
    expect(requiredGuardsForDate([], monday)).toBe(0)
  })

  it('an IDOF that has not started yet on the date requires 0', () => {
    const rows = [idof({ start_date: '2099-01-01', ...everyDayDs(1), ...nsEveryDay(1) })]
    expect(requiredGuardsForDate(rows, monday)).toBe(0)
  })
})

// Source of a store's guard count is decided per STORE and ignores dates: any PERMANENT IDOF row
// with a per-day count in either shift makes the IDOF the source (static ds/ns + live temporary delta otherwise).
describe('idofCoversStore', () => {
  it('NS-only row covers the store', () => {
    expect(idofCoversStore([idof({ mon_ns_count: 1 })])).toBe(true)
  })
  it('rows with only zero counts do not cover the store', () => {
    expect(idofCoversStore([idof({}), idof({ request_type: 'decrease' })])).toBe(false)
  })
  it('no rows does not cover the store', () => {
    expect(idofCoversStore([])).toBe(false)
  })
  it('an ENDED row with counts still covers the store (date-agnostic)', () => {
    expect(idofCoversStore([idof({ start_date: '2025-01-01', end_date: '2025-02-01', ...everyDayDs(1) })])).toBe(true)
  })
  it('a not-yet-started row with counts covers the store', () => {
    expect(idofCoversStore([idof({ start_date: '2099-01-01', ...everyDayDs(1) })])).toBe(true)
  })
  it('a store with only TEMPORARY rows (augmentation or reduction) is not covered', () => {
    expect(idofCoversStore([idof({ post_type: 'temporary', ...everyDayDs(1) })])).toBe(false)
    expect(idofCoversStore([idof({ post_type: 'temporary', request_type: 'decrease', ...everyDayDs(1) })])).toBe(false)
  })
  it('a temporary row next to a permanent row still leaves the store covered', () => {
    expect(idofCoversStore([idof({ post_type: 'temporary', ...everyDayDs(1) }), idof({ ...everyDayDs(1) })])).toBe(true)
  })
})

// Saved count + the live temporary delta (signed, jointly clamped at 0) for a store no permanent IDOF decides.
describe('staticGdsWithTemp / requiredGuardsForStore', () => {
  const day = '2026-06-01'
  const aug = idof({ post_type: 'temporary', start_date: '2026-05-30', end_date: '2026-06-05', ...everyDayDs(1) })
  const red = idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-05-30', end_date: '2026-06-05', ...everyDayDs(1) })
  const pastAug = idof({ post_type: 'temporary', start_date: '2026-01-01', end_date: '2026-01-05', ...everyDayDs(1) })
  it('adds a live augmentation to the saved count', () => {
    expect(staticGdsWithTemp(1, [aug], day, 'day')).toBe(2)
  })
  it('subtracts a live temporary reduction and never goes below 0', () => {
    expect(staticGdsWithTemp(2, [red], day, 'day')).toBe(1)
    expect(staticGdsWithTemp(1, [red, red], day, 'day')).toBe(0)
  })
  it('ignores an ended temporary row and treats a null saved count as 0', () => {
    expect(staticGdsWithTemp(1, [pastAug], day, 'day')).toBe(1)
    expect(staticGdsWithTemp(null, [], day, 'night')).toBe(0)
  })
  it('required figure of a temporary-only store is its saved counts + the live delta (not the ledger alone)', () => {
    expect(requiredGuardsForStore([aug], day, { ds_count: 1, ns_count: 1, start_date: null })).toBe(3)
    expect(requiredGuardsForStore([pastAug], day, { ds_count: 1, ns_count: 1, start_date: null })).toBe(2)
    expect(requiredGuardsForStore([], day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(1)
  })
  it('DS/NS cells of a static-only store follow the saved counts (a ledger-only read shows neither shift)', () => {
    expect(shiftHasPostForStore([], 'ds', day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(true)
    expect(shiftHasPostForStore([], 'ns', day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(false)
    // A temporary augmentation on the NS shift adds a post to a saved 0; an ended one does not.
    const nsAug = idof({ post_type: 'temporary', start_date: '2026-05-30', end_date: '2026-06-05', sun_ns_count: 1, mon_ns_count: 1, tue_ns_count: 1, wed_ns_count: 1, thu_ns_count: 1, fri_ns_count: 1, sat_ns_count: 1 })
    expect(shiftHasPostForStore([nsAug], 'ns', day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(true)
    // A reduction covering the whole week (Sun 05-31 .. Sat 06-06) cancels the saved DS post; one that leaves a day uncovered does not.
    const weekRed = idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-05-31', end_date: '2026-06-06', ...everyDayDs(1) })
    expect(shiftHasPostForStore([weekRed], 'ds', day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(false)
    expect(shiftHasPostForStore([red], 'ds', day, { ds_count: 1, ns_count: 0, start_date: null })).toBe(true)
  })
  it('DS/NS cells of a permanent-IDOF store keep the ledger reading, whatever the saved counts say', () => {
    expect(shiftHasPostForStore([idof({ ...everyDayDs(1) })], 'ns', day, { ds_count: 5, ns_count: 5, start_date: null })).toBe(false)
    expect(shiftHasPostForStore([idof({ ...everyDayDs(1) })], 'ds', day, { ds_count: 0, ns_count: 0, start_date: null })).toBe(true)
  })
  // The admin stores list shows every branch, closed ones included: a terminated branch with stale saved counts
  // and no permanent IDOF must keep reading 0 / no DS-NS window (as before the saved-count fallback), an active one counts.
  it('a terminated static-only branch reads 0 required and no DS/NS window; an active or single_post one still counts', () => {
    const stale = { ds_count: 1, ns_count: 1, start_date: null }
    expect(requiredGuardsForStore([], day, { ...stale, status: 'terminated' })).toBe(0)
    expect(shiftHasPostForStore([], 'ds', day, { ...stale, status: 'terminated' })).toBe(false)
    expect(shiftHasPostForStore([], 'ns', day, { ...stale, status: 'terminated' })).toBe(false)
    expect(requiredGuardsForStore([], day, { ...stale, status: 'operational' })).toBe(2)
    expect(requiredGuardsForStore([], day, { ...stale, status: 'single_post' })).toBe(2)
    expect(shiftHasPostForStore([], 'ds', day, { ...stale, status: 'operational' })).toBe(true)
    // A permanent IDOF keeps its ledger reading whatever the status.
    expect(requiredGuardsForStore([idof({ ...everyDayDs(1) })], day, { ...stale, status: 'terminated' })).toBe(1)
  })
  it('required figure of a permanent-IDOF store is the ledger, whatever the stale saved counts say', () => {
    expect(requiredGuardsForStore([idof({ ...everyDayDs(1) })], day, { ds_count: 5, ns_count: 5, start_date: null })).toBe(1)
    // An ended permanent IDOF still reads 0 (per-store rule, date-agnostic).
    expect(requiredGuardsForStore([idof({ start_date: '2025-01-01', end_date: '2025-02-01', ...everyDayDs(1) })], day, { ds_count: 5, ns_count: 5, start_date: null })).toBe(0)
  })
})

// DAR's per-date source: the per-store rule, except before the store's first IDOF starts.
describe('idofSourceForDate', () => {
  it('no IDOF: static fallback', () => {
    expect(idofSourceForDate([], '2026-06-01')).toBe(false)
    expect(idofSourceForDate([idof({})], '2026-06-01')).toBe(false)
  })
  it('date before the first IDOF starts: static fallback', () => {
    expect(idofSourceForDate([idof({ start_date: '2026-09-01', ...everyDayDs(1) })], '2026-06-01')).toBe(false)
  })
  it('date before the earliest start among several rows: static fallback; from it on: IDOF', () => {
    const rows = [idof({ start_date: '2026-09-01', ...everyDayDs(1) }), idof({ start_date: '2026-07-01', ...everyDayDs(1) })]
    expect(idofSourceForDate(rows, '2026-06-30')).toBe(false)
    expect(idofSourceForDate(rows, '2026-07-01')).toBe(true)
  })
  it('date within the IDOF window: IDOF', () => {
    expect(idofSourceForDate([idof({ start_date: '2026-01-01', ...everyDayDs(1) })], '2026-06-01')).toBe(true)
  })
  it('date after an ENDED IDOF: still the IDOF (reads 0, no static resurrection)', () => {
    expect(idofSourceForDate([idof({ start_date: '2025-01-01', end_date: '2025-02-01', ...everyDayDs(1) })], '2026-06-01')).toBe(true)
  })
  it('zero-count rows do not move the earliest start', () => {
    const rows = [idof({ start_date: '2020-01-01' }), idof({ start_date: '2026-09-01', ...everyDayDs(1) })]
    expect(idofSourceForDate(rows, '2026-06-01')).toBe(false)
  })
  it('a store with only TEMPORARY rows (augmentation / reduction) keeps the static fallback', () => {
    const aug = idof({ post_type: 'temporary', start_date: '2026-06-01', end_date: '2026-06-02', ...everyDayDs(1) })
    const red = idof({ post_type: 'temporary', request_type: 'decrease', start_date: '2026-06-01', end_date: '2026-06-02', ...everyDayDs(1) })
    expect(idofSourceForDate([aug], '2026-06-01')).toBe(false)
    expect(idofSourceForDate([aug], '2026-06-10')).toBe(false)
    expect(idofSourceForDate([red], '2026-06-10')).toBe(false)
  })
  it('a temporary row dated before the first permanent start does not move it: static fallback until that start', () => {
    const rows = [
      idof({ post_type: 'temporary', start_date: '2026-06-01', end_date: '2026-06-02', ...everyDayDs(1) }),
      idof({ post_type: 'permanent', start_date: '2026-09-01', ...everyDayDs(1) }),
    ]
    expect(idofSourceForDate(rows, '2026-06-10')).toBe(false)
    expect(idofSourceForDate(rows, '2026-08-31')).toBe(false)
    expect(idofSourceForDate(rows, '2026-09-01')).toBe(true)
  })
})

// The stand-in lets every count helper give the per-store rule's answer (CLAUDE.md invariant #3) for a store with
// no permanent IDOF row. It must stay out of anything that lists, times or bills IDOF rows.
describe('countLedgerForStore', () => {
  const day = '2026-06-01' // Monday
  const store = (over: Partial<{ id: string; ds_count: number | null; ns_count: number | null; status: string; start_date: string | null }> = {}) =>
    ({ id: 'd', ds_count: 0, ns_count: 0, status: 'operational', start_date: null, ...over })
  const tempAug = (n: number, start = '2026-05-30', end = '2026-06-05') =>
    idof({ id: 't', post_type: 'temporary', start_date: start, end_date: end, ...everyDayDs(n) })
  const tempRed = (n: number, start = '2026-05-30', end = '2026-06-05') =>
    idof({ id: 'r', post_type: 'temporary', request_type: 'decrease', start_date: start, end_date: end, ...everyDayDs(n) })
  const standIns = (rows: IdofEntry[]) => rows.filter((r) => isSavedCountStandIn(r))

  // Catches: a covered store's stale saved count (the ~100 unsynced stores) leaking into the ledger.
  it('adds no stand-in for a covered store even when its saved count disagrees', () => {
    const rows = [idof({ id: 'p', ...everyDayDs(1) })]
    const out = countLedgerForStore(rows, store({ ds_count: 3 }), idofCoversStore(rows))
    expect(requiredGuardsForDate(out, day)).toBe(1)
    expect(standIns(out)).toHaveLength(0)
  })

  // Catches: a terminated store reviving on a grid, pin or snapshot from its stale saved count.
  it('adds no stand-in for a terminated store', () => {
    const out = countLedgerForStore([], store({ ds_count: 2, ns_count: 1, status: 'terminated' }), false)
    expect(requiredGuardsForDate(out, day)).toBe(0)
    expect(out).toHaveLength(0)
  })

  // Catches: a 0/0 store getting a judged (all-zero) line and no longer reading "don't judge".
  it('adds no stand-in for 0/0', () => {
    expect(countLedgerForStore([], store(), false)).toHaveLength(0)
  })

  // Catches: #2336 - manpower showing 1 required for a saved-2 store with a live +1 (should be 3).
  it('saved ds=2 plus a live temporary +1 requires 3', () => {
    const out = countLedgerForStore([tempAug(1)], store({ ds_count: 2 }), false)
    expect(requiredGuardsForDate(out, day)).toBe(3)
  })

  // Catches: a temporary reduction larger than the saved count going negative.
  it('saved ds=2 plus a live temporary -5 clamps at 0', () => {
    const out = countLedgerForStore([tempRed(5)], store({ ds_count: 2 }), false)
    expect(requiredGuardsForDate(out, day)).toBe(0)
  })

  // Catches: #2335 - an active saved-count store with no IDOF rows missing from the grid.
  it('hasLiveRequirement is true for an active saved-count store with no IDOF rows', () => {
    expect(hasLiveRequirement(countLedgerForStore([], store({ ds_count: 1 }), false), day)).toBe(true)
    expect(hasLiveRequirement([], day)).toBe(false)
  })

  // Catches: #2335 bug case 2 - a one-day +1 making the store appear only in the week that holds the augmentation.
  it('temporary-only store with saved 1 and a one-day +1 on Thursday is live every week', () => {
    const thu = idof({ id: 't', post_type: 'temporary', start_date: '2026-06-04', end_date: '2026-06-04', thu_ds_count: 1 })
    const out = countLedgerForStore([thu], store({ ds_count: 1 }), false)
    expect(hasLiveRequirement(out, '2026-06-01')).toBe(true)
    expect(hasLiveRequirement(out, '2026-06-08')).toBe(true)
  })

  // Catches: the stand-in's 0 hours / saved row changing a window, a rate or a drift verdict.
  it('window and drift helpers drop the stand-in', () => {
    const det = { duty_ds_start: '07:00:00', duty_ds_end: '17:00:00', duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null }
    const rows = [idof({ id: 't', post_type: 'temporary', hours_per_day: 10, ...everyDayDs(1) })]
    const out = countLedgerForStore(rows, store({ ds_count: 1 }), false)
    expect(standIns(out)).toHaveLength(1)
    expect(expectedShiftWindows(det, out)).toEqual(expectedShiftWindows(det, rows))
    expect(idofRatesForShift(out, 'ds')).toEqual(idofRatesForShift(rows, 'ds'))
    expect(idofRowsForShift(out, 'ds')).toEqual(idofRowsForShift(rows, 'ds'))
    expect(driftSummary(det, out)).toEqual(driftSummary(det, rows))
    expect(driftSummary(det, out).anyDrift).toBe(false)
    const m = new Map([['d', out]])
    expect(collectDriftingStores([{ id: 'd', name: 'S', ...det }], m)).toEqual([])
    expect(dutyTimeForBranch(out)).toEqual(dutyTimeForBranch(rows))
    expect(dutyTimeForBranch(out)).toEqual({ ds: '—', ns: '—' })
  })

  const weekRed = () => tempRed(1, '2026-05-31', '2026-06-06')

  // Catches: a store whose only post is reduced away for the whole week staying live (stand-in: joint effective test).
  it('saved 1 plus a full-week temporary -1 is not live', () => {
    const out = countLedgerForStore([weekRed()], store({ ds_count: 1 }), false)
    expect(hasLiveRequirement(out, day)).toBe(false)
    expect(shiftHasPost(out, 'ds', day)).toBe(false)
  })

  it('saved 1 plus a -3 on one day only stays live', () => {
    const one = idof({ id: 'r', post_type: 'temporary', request_type: 'decrease', start_date: day, end_date: day, mon_ds_count: 3 })
    const out = countLedgerForStore([one], store({ ds_count: 1 }), false)
    expect(hasLiveRequirement(out, day)).toBe(true)
    expect(shiftHasPost(out, 'ds', day)).toBe(true)
  })

  // Catches: the weekly helpers going joint for REAL ledgers, which would let the DQ fix flow suggest terminating a
  // store whose permanent post is only temporarily suspended.
  it('a covered store with permanent +1 and a full-week temporary -1 stays live', () => {
    const rows = [idof({ id: 'p', ...everyDayDs(1) }), weekRed()]
    const out = countLedgerForStore(rows, store({ ds_count: 1 }), idofCoversStore(rows))
    expect(standIns(out)).toHaveLength(0)
    expect(hasLiveRequirement(out, day)).toBe(true)
    expect(shiftHasPost(out, 'ds', day)).toBe(true)
  })

  // Catches: a date-filtered read (ended permanent row absent from the rows) reviving the saved count.
  it('a covered store whose permanent row is ENDED gets no stand-in when covered=true is passed', () => {
    const out = countLedgerForStore([], store({ ds_count: 3 }), true)
    expect(out).toHaveLength(0)
    expect(requiredGuardsForDate(out, day)).toBe(0)
  })

  it('single_post saved-count store gets the stand-in', () => {
    const out = countLedgerForStore([], store({ ds_count: 1, status: 'single_post' }), false)
    expect(standIns(out)).toHaveLength(1)
    expect(requiredGuardsForDate(out, day)).toBe(1)
  })

  // Catches: soundoffs-hidden (column list has no id) throwing in the weekly helpers on isSavedCountStandIn.
  it('hasLiveRequirement and shiftHasPost accept rows without an id', () => {
    const { id: _id, ...noId } = idof({ ...everyDayDs(1) }) as IdofEntry & { id?: string }
    void _id
    const rows = [noId as unknown as IdofEntry]
    expect(hasLiveRequirement(rows, day)).toBe(true)
    expect(shiftHasPost(rows, 'ds', day)).toBe(true)
    expect(shiftHasPost(rows, 'ns', day)).toBe(false)
  })

  // Catches: the stand-in's fake 12h rate reaching hours / rates (idof-basis, rollup drift, DQ fix).
  it('distinctIdofHours ignores the stand-in', () => {
    const out = countLedgerForStore([], store({ ds_count: 2, ns_count: 1 }), false)
    expect(standIns(out)).toHaveLength(1)
    expect(distinctIdofHours(out, 'day', day)).toEqual([])
    expect(distinctIdofHours(out, 'night', day)).toEqual([])
  })

  // authorizedHoursForDate is safe only because the stand-in's hours_per_day is 0, not null (`?? 8`).
  it('authorizedHoursForDate adds no hours for the stand-in', () => {
    const out = countLedgerForStore([], store({ ds_count: 2, ns_count: 1 }), false)
    expect(authorizedHoursForDate(out, day, 'day')).toBe(0)
    expect(authorizedHoursForDate(out, day, 'night')).toBe(0)
  })

  // Documents that TS matches real IDOF rows here (no end_date gate); SQL live_dets drops a store past its end_date.
  it("the stand-in ignores the store's end_date", () => {
    const out = countLedgerForStore([], { ...store({ ds_count: 1 }), end_date: '2020-01-01' } as ReturnType<typeof store>, false)
    expect(requiredGuardsForDate(out, day)).toBe(1)
  })

  // Catches (#2386): a store created mid-window reading its saved count on days before it existed.
  it('a saved-count store whose start_date is mid-window requires 0 before it and its saved count from it', () => {
    const out = countLedgerForStore([], store({ ds_count: 2, start_date: '2026-06-03' }), false)
    expect(requiredGuardsForDate(out, '2026-06-02')).toBe(0)
    expect(requiredGuardsForDate(out, '2026-06-03')).toBe(2)
    expect(requiredGuardsForDate(out, '2026-06-04')).toBe(2)
  })

  // Catches (#2386): the weekly membership tests (grid, manpower, alerts) listing a store the week before it starts.
  it('hasLiveRequirement is false for a week wholly before the start date and true for the week it starts', () => {
    const out = countLedgerForStore([], store({ ds_count: 1, start_date: '2026-06-10' }), false) // a Wednesday
    expect(hasLiveRequirement(out, '2026-06-03')).toBe(false) // week of 05-31..06-06
    expect(hasLiveRequirement(out, '2026-06-10')).toBe(true) // week of 06-07..06-13 (the start week)
  })

  it('a NULL start date stays unbounded', () => {
    const out = countLedgerForStore([], store({ ds_count: 2, start_date: null }), false)
    expect(requiredGuardsForDate(out, '1999-01-04')).toBe(2)
    expect(requiredGuardsForDate(out, '2099-01-04')).toBe(2)
  })
})

// Catches: the DAR list and the two DAR pages computing the per-shift figures differently (list read the ledger only).
describe('darAuthorizedForDate', () => {
  it('uses saved counts before the first permanent IDOF start and the ledger after', () => {
    const rows = [idof({ start_date: '2026-06-10', ...everyDayDs(2) })]
    const saved = { ds_count: 5, ns_count: 1 }
    const before = darAuthorizedForDate(rows, '2026-06-01', saved)
    expect(before).toEqual({ idofCovers: false, dsPerm: 5, dsTotal: 5, nsPerm: 1, nsTotal: 1 })
    const after = darAuthorizedForDate(rows, '2026-06-15', saved)
    expect(after).toEqual({ idofCovers: true, dsPerm: 2, dsTotal: 2, nsPerm: 0, nsTotal: 0 })
  })
})

// #544: an IDOF cancellation is a NEW `decrease` row, so a rate list built from the increases alone keeps the
// cancelled rate forever.
describe('authorized rates net out cancelled guard orders', () => {
  const ref = '2026-06-01'
  const tenHourWindow = { duty_ds_start: '06:00:00', duty_ds_end: '16:00:00', duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null }
  const line = (id: string, rate: number, extra: Partial<IdofEntry> = {}, guards = 1) =>
    idof({ id, hours_per_day: rate, ...everyDayDs(guards), ...extra })
  const cancel = (id: string, rate: number, extra: Partial<IdofEntry> = {}) =>
    line(id, rate, { request_type: 'decrease', start_date: '2026-03-01', ...extra })

  it('drops a fully cancelled rate, so a correct 10h shift is not a mismatch', () => {
    const rows = [line('old', 12), cancel('cut', 12), line('new', 10, { start_date: '2026-04-01' })]
    expect(idofRatesForShift(rows, 'ds', ref)).toEqual([10])
    expect(distinctIdofHours(rows, 'day', ref)).toEqual([10])
    // "Resolve mismatch" rewrites these rows: a cancelled order must not be among them.
    expect(idofRowsForShift(rows, 'ds', ref).map((r) => r.id)).toEqual(['new'])
    expect(driftSummary(tenHourWindow, rows, { date: ref }).anyDrift).toBe(false)
  })

  it('keeps both of two rates that are really live', () => {
    expect(distinctIdofHours([line('a', 12), line('b', 10)], 'day', ref)).toEqual([10, 12])
  })

  it('does not let a future-dated cancellation hide the rate that is live today', () => {
    const rows = [line('a', 12), cancel('cut', 12, { start_date: '2026-12-01' })]
    expect(idofRatesForShift(rows, 'ds', ref)).toEqual([12])
  })

  it('keeps a rate that is only partly reduced', () => {
    expect(idofRatesForShift([line('a', 12, {}, 2), cancel('cut', 12)], 'ds', ref)).toEqual([12])
  })
})
