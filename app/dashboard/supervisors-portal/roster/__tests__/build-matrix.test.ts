import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import type { StaffRow } from '@/lib/staffing/on-duty'
import { buildRosterMatrix, type RosterPoolInput } from '../build-matrix'

// 2026-06-08 is a Monday. "Flat" lines carry the same count on every day of the week.
const TODAY = '2026-06-08'
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

function idof(partial: Partial<IdofEntry>): IdofEntry {
  return {
    id: 'x', detachment_id: 'd', start_date: '2026-01-01', end_date: null, idof_number: null,
    request_type: 'increase', post_type: 'permanent', shift: 'day',
    sun_count: 0, mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0,
    sun_ds_count: 0, mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0,
    sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
    ...partial,
  } as unknown as IdofEntry
}

/** A line with `ds` day-shift and `ns` night-shift posts on every day of the week. */
function flat(detachmentId: string, label: string, ds: number, ns = 0, extra: Partial<IdofEntry> = {}): IdofEntry {
  const cols: Record<string, number> = {}
  for (const d of DOW) { cols[`${d}_ds_count`] = ds; cols[`${d}_ns_count`] = ns }
  return idof({ id: `id-${label}`, idof_number: label, detachment_id: detachmentId, ...cols, ...extra })
}

let seq = 0
function staff(detachmentId: string, employeeType: string, status: string, n = 1, id?: string): StaffRow[] {
  return Array.from({ length: n }, () => ({
    id: id ?? `e${++seq}`, detachment_id: detachmentId, employee_type: employeeType, status,
  }))
}

const NAMES = new Map([['M', 'Main Det'], ['S', 'Sub Det'], ['U', 'Unlinked Det']])
const NONE: ReadonlySet<string> = new Set()
const base = {
  detNames: NAMES, overdueIds: NONE, mainOfficeId: null as string | null, today: TODAY,
  displayRatio: null as string | null, relieverPositionGuardIds: NONE,
}

// Pool M: main M (4:1, 10 DS flat, 14 on duty) + sub S (6:1, 3 DS flat + temporary 2 DS, 5 on duty).
function poolMS(visibility: 'full' | 'sub-only'): RosterPoolInput {
  return {
    mainId: 'M', mainName: 'Main Det', memberIds: ['M', 'S'], subIds: ['S'], relieverRatio: '4:1', visibility,
    subRatios: { S: '6:1' },
    idofRows: [
      flat('M', 'M-IDOF-1', 10),
      flat('S', 'S-IDOF-1', 3),
      flat('S', 'S-TEMP-1', 2, 0, { post_type: 'temporary' }),
    ],
    staff: [...staff('M', 'guard', 'on_duty', 14), ...staff('S', 'guard', 'on_duty', 5)],
    stores: new Map(), covered: NONE,
  }
}

describe('buildRosterMatrix', () => {
  it('full pool (main in reach): figures = combineAtoms over raw member rows; main ratio; label', () => {
    const m = buildRosterMatrix({ ...base, pools: [poolMS('full')], scopeIds: new Set(['M']) })
    // permDs = 10 + 3 = 13, tempDs = 2 → regDs 13, augDs = max(0,15) − 13 = 2, neededTodayDs 15 (NS 0)
    // weekPeakDs = 13 (flat every day) → requiredRegularDs 13; K = main's 4 (S's 6:1 is ignored)
    // onDuty = 14 + 5 = 19; regularGap = 19 − 15 = 4 = cushion
    // relieverDemandFrac = 13/4 = 3.25 → relieversNeeded floor = 3; cushion 4 > 3 → EXCESS, delta 4 − 3 = 1
    expect(m).toMatchObject({
      requiredRegularDs: 13, requiredRegularNs: 0, totalRequiredRegular: 13,
      augmentationDs: 2, augmentationNs: 0, augmentationReductionDs: 0, augmentationReductionNs: 0, totalAugmentation: 2,
      requiredRegularManpower: 15, neededTodayDs: 15, neededTodayNs: 0,
      regRelieverDs: 3.25, regRelieverNs: 0, regRelieverTotal: 3.25,
      redRelieverDs: 0, redRelieverNs: 0, redRelieverTotal: 0, totalReductionDs: 0, totalReductionNs: 0,
      netRequiredRelievers: 3,
      totalActiveOnDuty: 19, displayOnDuty: 19, incoming: 0,
      lackingOrDayoff: 4, lackingOrDayoffLabel: 'WITH_DAY_OFF', guardsOnDayOffToday: 0,
      relieverDelta: 1, relieverDeltaLabel: 'EXCESS', relieverRatio: 4,
      poolLabel: 'Pooled: Main Det + 1 sub-detachment', verdictHidden: false, pooledNotes: [],
    })
    // The week table sums the members' permanent lines per day (10 + 3), temporary lines are not in it.
    expect(m.weekly).toHaveLength(7)
    expect(m.weekly.every((w) => w.guardNoDs === 13 && w.guardNoNs === 0)).toBe(true)
  })

  it('sub-only scope (main out of reach): own posts/staff shown, verdict hidden, pooled note', () => {
    // The pool input carries the MAIN's rows and staff too — the builder must not use them.
    const m = buildRosterMatrix({ ...base, pools: [poolMS('sub-only')], scopeIds: new Set(['S']) })
    // S alone: permDs 3 + tempDs 2 → regDs 3, augDs 2, neededTodayDs 5; weekPeakDs 3; onDuty 5 (S only)
    // S's own ratio 6:1 → relieverDemandFrac 3/6 = 0.5 → relieversNeeded 0
    expect(m).toMatchObject({
      verdictHidden: true,
      pooledNotes: [{ subName: 'Sub Det', mainName: 'Main Det' }],
      poolLabel: null,
      totalActiveOnDuty: 5, displayOnDuty: 5,
      requiredRegularDs: 3, totalRequiredRegular: 3, requiredRegularManpower: 5, neededTodayDs: 5,
      augmentationDs: 2, netRequiredRelievers: 0, relieverRatio: 6,
    })
    // Privacy: nothing of the pool (main rows, main staff, pooled sums) is in the payload that reaches the client.
    const wire = JSON.stringify(m)
    expect(wire).not.toContain('M-IDOF-1')
    expect(wire).not.toContain('pooled sub-detachment')
    expect(m.weekly.every((w) => w.guardNoDs === 3)).toBe(true)
    expect(m.totalActiveOnDuty).not.toBe(19)
    expect(m.requiredRegularDs).not.toBe(13)
  })

  it('mixed scope: verdict over full pools only; sub-only member listed in the note, not in the figures', () => {
    const unlinked: RosterPoolInput = {
      mainId: 'U', mainName: 'Unlinked Det', memberIds: ['U'], subIds: [], relieverRatio: '4:1', visibility: 'full',
      idofRows: [flat('U', 'U-IDOF-1', 6)],
      staff: staff('U', 'guard', 'on_duty', 6),
      stores: new Map(), covered: NONE,
    }
    const m = buildRosterMatrix({ ...base, pools: [unlinked, poolMS('sub-only')], scopeIds: new Set(['U', 'S']) })
    // Only U counts: 6 posts, 6 on duty → gap 0, COMPLETE; S's 5 on duty / 3 posts stay out of the figures.
    // 6/4 = 1.5 → relieversNeeded 1, cushion 0 → LACKING relievers (delta −1)
    expect(m).toMatchObject({
      verdictHidden: false,
      totalActiveOnDuty: 6, requiredRegularDs: 6, requiredRegularManpower: 6, neededTodayDs: 6,
      lackingOrDayoff: 0, lackingOrDayoffLabel: 'COMPLETE',
      netRequiredRelievers: 1, relieverDelta: -1, relieverDeltaLabel: 'LACKING',
      poolLabel: null,
      pooledNotes: [{ subName: 'Sub Det', mainName: 'Main Det' }],
    })
    expect(JSON.stringify(m)).not.toContain('M-IDOF-1')
  })

  it('out-of-scope member IDOF lines count but their labels are hidden', () => {
    const m = buildRosterMatrix({ ...base, pools: [poolMS('full')], scopeIds: new Set(['M']) })
    // M is in scope → its label is shown; S is not → its 3 posts count (13 total) under the generic label.
    const monday = m.weekly[0]
    expect(monday.day).toBe('Monday')
    expect(monday.guardNoDs).toBe(13)
    expect(monday.idofSources.ds).toContain('M-IDOF-1')
    expect(monday.idofSources.ds).toContain('pooled sub-detachment')
    expect(monday.idofSources.ds).not.toContain('S-IDOF-1')
    expect(JSON.stringify(m)).not.toContain('S-IDOF-1')
  })

  // A saved-count sub (no IDOF row) in a pool whose main has a permanent IDOF of 10 DS.
  const savedSubPool = (): RosterPoolInput => ({
    mainId: 'M', mainName: 'Main Det', memberIds: ['M', 'S'], subIds: ['S'], relieverRatio: '4:1', visibility: 'full',
    idofRows: [flat('M', 'M-IDOF-1', 10)],
    staff: staff('M', 'guard', 'on_duty', 12),
    stores: new Map([
      ['M', { id: 'M', ds_count: null, ns_count: null, status: 'operational', start_date: null }],
      ['S', { id: 'S', ds_count: 2, ns_count: 0, status: 'operational', start_date: null }],
    ]),
    covered: new Set(['M']),
  })

  // Catches (#2336): the roster's weekly table disagreeing with the pool atom for a saved-count store, and the stand-in's
  // synthetic id ("saved-count:...") reaching the page as an IDOF source label.
  it('weekly counts equal the atom for a saved-count store and no row carries a saved-count: IDOF source', () => {
    const m = buildRosterMatrix({ ...base, pools: [savedSubPool()], scopeIds: new Set(['M', 'S']) })
    expect(m.neededTodayDs).toBe(12)
    expect(m.weekly.every((w) => w.guardNoDs === 12)).toBe(true)
    expect(m.weekly[0].idofSources.ds).toContain('Saved count')
    expect(JSON.stringify(m)).not.toContain('saved-count:')
  })

  // Catches (Fable P3-7): the label "Saved count" revealing which out-of-scope member runs on its saved count.
  it('an out-of-scope saved-count member shows the pooled label, not "Saved count"', () => {
    const m = buildRosterMatrix({ ...base, pools: [savedSubPool()], scopeIds: new Set(['M']) })
    expect(m.weekly[0].guardNoDs).toBe(12)
    expect(m.weekly[0].idofSources.ds).toContain('pooled sub-detachment')
    expect(JSON.stringify(m)).not.toContain('Saved count')
  })

  it('IAO is incoming, SA/office are not on duty, overdue guard is not on duty', () => {
    const overdueGuard = staff('U', 'guard', 'on_duty', 1, 'overdue-guard')
    const unlinked: RosterPoolInput = {
      mainId: 'U', mainName: 'Unlinked Det', memberIds: ['U'], subIds: [], relieverRatio: '4:1', visibility: 'full',
      idofRows: [flat('U', 'U-IDOF-1', 4)],
      stores: new Map(), covered: NONE,
      staff: [
        ...staff('U', 'guard', 'on_duty', 3),
        ...staff('U', 'sa', 'on_duty', 1),                       // SA counts only at the main office (not U)
        ...staff('U', 'office', 'on_duty', 1),                   // office staff never count
        ...staff('U', 'guard', 'issued_assignment_order', 2),    // incoming
        ...overdueGuard,                                         // flips to awol_unverified
      ],
    }
    const m = buildRosterMatrix({
      ...base, pools: [unlinked], scopeIds: new Set(['U']),
      overdueIds: new Set(['overdue-guard']), mainOfficeId: 'OFFICE',
    })
    // on duty = 3 (the SA, the office row, the IAOs and the overdue guard are all excluded); incoming = 2
    // neededToday = 4 → gap 3 − 4 = −1 (LACKING); 4/4 = 1 reliever needed, cushion 0 → LACKING relievers (−1)
    expect(m).toMatchObject({
      totalActiveOnDuty: 3, displayOnDuty: 3, incoming: 2,
      neededTodayDs: 4, requiredRegularManpower: 4,
      lackingOrDayoff: -1, lackingOrDayoffLabel: 'LACKING',
      netRequiredRelievers: 1, relieverDelta: -1, relieverDeltaLabel: 'LACKING',
      verdictHidden: false, poolLabel: null,
    })
  })

  it('both main and sub in scope: the same pooled figures as main-only, no pooled note, verdict shown', () => {
    const mainOnly = buildRosterMatrix({ ...base, pools: [poolMS('full')], scopeIds: new Set(['M']) })
    const both = buildRosterMatrix({ ...base, pools: [poolMS('full')], scopeIds: new Set(['M', 'S']) })
    expect(both).toMatchObject({
      requiredRegularDs: 13, requiredRegularManpower: 15, neededTodayDs: 15, totalActiveOnDuty: 19,
      netRequiredRelievers: 3, lackingOrDayoff: 4, relieverDelta: 1, relieverDeltaLabel: 'EXCESS',
      poolLabel: 'Pooled: Main Det + 1 sub-detachment', verdictHidden: false, pooledNotes: [],
    })
    // Every figure matches; only the IDOF source chips differ (the sub's line label is now visible).
    const { weekly: bothWeek, ...bothFigures } = both
    const { weekly: mainWeek, ...mainFigures } = mainOnly
    expect(bothFigures).toEqual(mainFigures)
    expect(bothWeek[0].idofSources.ds).toEqual(expect.arrayContaining(['M-IDOF-1', 'S-IDOF-1']))
    expect(mainWeek[0].guardNoDs).toBe(bothWeek[0].guardNoDs)
  })
})
