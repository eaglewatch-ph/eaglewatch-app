import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import {
  parseWorkRestRatio,
  netRequiredReliever,
  computeManpowerRollup,
  type DetachmentRollupInput,
  type GuardSlot,
} from '../manpower-rollup'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'

const REF = '2026-07-01' // a Wednesday

interface IdofOpts {
  count?: number
  shift?: 'ds' | 'ns'
  hours?: number
  request_type?: 'increase' | 'decrease'
  post_type?: 'permanent' | 'temporary'
  start_date?: string
  end_date?: string | null
}

/** Build a permanent-increase IDOF row with a flat count on every day. */
function idof(opts: IdofOpts): IdofEntry {
  const c = opts.count ?? 1
  const isDs = (opts.shift ?? 'ds') === 'ds'
  const dow = (p: string) => ({
    [`sun_${p}_count`]: c, [`mon_${p}_count`]: c, [`tue_${p}_count`]: c, [`wed_${p}_count`]: c,
    [`thu_${p}_count`]: c, [`fri_${p}_count`]: c, [`sat_${p}_count`]: c,
  })
  const zero = (p: string) => ({
    [`sun_${p}_count`]: 0, [`mon_${p}_count`]: 0, [`tue_${p}_count`]: 0, [`wed_${p}_count`]: 0,
    [`thu_${p}_count`]: 0, [`fri_${p}_count`]: 0, [`sat_${p}_count`]: 0,
  })
  return {
    request_type: opts.request_type ?? 'increase',
    post_type: opts.post_type ?? 'permanent',
    start_date: opts.start_date ?? '2020-01-01',
    end_date: opts.end_date ?? null,
    hours_per_day: opts.hours ?? 12,
    ...(isDs ? dow('ds') : zero('ds')),
    ...(isDs ? zero('ns') : dow('ns')),
  } as unknown as IdofEntry
}

function det(over: Partial<DetachmentRollupInput>): DetachmentRollupInput {
  return {
    id: over.id ?? 'x',
    name: over.name ?? 'McDo X',
    city: over.city ?? null,
    area: over.area ?? 'NCR',
    status: over.status ?? 'single_post',
    ds_count: over.ds_count ?? null,
    ns_count: over.ns_count ?? null,
    start_date: over.start_date ?? null,
    franchise_owner: over.franchise_owner ?? null,
    reliever_ratio: over.reliever_ratio ?? '5:1',
    shift_cutoff_time: over.shift_cutoff_time ?? null,
    ddo_shift_hours: over.ddo_shift_hours ?? null,
    duty_ds_start: over.duty_ds_start ?? null,
    duty_ds_end: over.duty_ds_end ?? null,
    duty_ns_start: over.duty_ns_start ?? null,
    duty_ns_end: over.duty_ns_end ?? null,
  }
}

describe('parseWorkRestRatio', () => {
  it('parses N:1 forms and rejects junk', () => {
    expect(parseWorkRestRatio('4:1')).toBe(4)
    expect(parseWorkRestRatio('5:1')).toBe(5)
    expect(parseWorkRestRatio(' 6 : 1 ')).toBe(6)
    expect(parseWorkRestRatio(null)).toBeNull()
    expect(parseWorkRestRatio('abc')).toBeNull()
  })
})

describe('netRequiredReliever (per-day basis)', () => {
  it('divides the DAILY authorized regular by the ratio (1 spare per N guards/day)', () => {
    const idofs = [idof({ shift: 'ds', count: 1 })] // 1 authorized guard/day
    const rel = netRequiredReliever(idofs, 5, REF)
    expect(rel.ds).toBeCloseTo(1 / 5) // 0.2 — per-day, NOT the weekly 7/5 = 1.4
    expect(rel.ns).toBe(0)
    expect(rel.total).toBeCloseTo(0.2)
  })
  it('returns zero reliever when ratio is null', () => {
    expect(netRequiredReliever([idof({})], null, REF)).toEqual({ ds: 0, ns: 0, total: 0 })
  })
})

describe('computeManpowerRollup', () => {
  it('man-hours = window posts × window hours, per region + combined', () => {
    const dets = [
      det({ id: 'a', area: 'NCR', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
      det({ id: 'b', area: 'Luzon', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }),
    ]
    const idofs = new Map([
      ['a', [idof({ shift: 'ds' }), idof({ shift: 'ns' })]],
      ['b', [idof({ shift: 'ns' })]],
    ])
    const { agg } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    const ncr = agg.manHours.find((m) => m.region === 'NCR')!.cell
    expect(ncr).toEqual({ day: 12, night: 12, total: 24 })
    const r3 = agg.manHours.find((m) => m.region === 'Region 3')!.cell
    expect(r3).toEqual({ day: 0, night: 10, total: 10 })
    expect(agg.manHoursTotal).toBe(34)
    // authorized man-hours now come from the ledger (b night: 12h line vs 10h window → 12)
    expect(agg.authManHoursTotal).toBe(36)
  })

  it('flags window_no_idof (phantom day window) and idof_no_window', () => {
    const dets = [
      // day window but no day IDOF post → phantom window
      det({ id: 'p', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
      // night IDOF post but no night window → idof_no_window
      det({ id: 'q' }),
    ]
    const idofs = new Map([
      ['p', [] as IdofEntry[]],
      ['q', [idof({ shift: 'ns' })]],
    ])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(dq.find((x) => x.detId === 'p' && x.kind === 'window_no_idof')).toBeTruthy()
    expect(dq.find((x) => x.detId === 'q' && x.kind === 'idof_no_window')).toBeTruthy()
  })

  it('carries saRefs onto a dq item, matching saByDet.get(detId) exactly', () => {
    const dets = [det({ id: 'p', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })]
    const idofs = new Map([['p', [] as IdofEntry[]]])
    const saByDet = new Map([['p', [{ name: 'Cruz, Juan D.', employeeId: 'e1' }, { name: 'Reyes, Ana M.', employeeId: null }]]])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG, saByDet)
    const item = dq.find((x) => x.detId === 'p' && x.kind === 'window_no_idof')
    expect(item?.saRefs).toEqual([{ name: 'Cruz, Juan D.', employeeId: 'e1' }, { name: 'Reyes, Ana M.', employeeId: null }])
  })

  it('defaults saRefs to [] when saByDet is omitted or has no entry', () => {
    const dets = [det({ id: 'p', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })]
    const idofs = new Map([['p', [] as IdofEntry[]]])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(dq.find((x) => x.detId === 'p')?.saRefs).toEqual([])
  })

  it('flags hours_drift when window length ≠ IDOF rate', () => {
    const dets = [det({ id: 'd', duty_ds_start: '06:00:00', duty_ds_end: '16:00:00' })] // 10h window
    const idofs = new Map([['d', [idof({ shift: 'ds', hours: 12 })]]]) // IDOF says 12h
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(dq.find((x) => x.kind === 'hours_drift')).toBeTruthy()
  })

  it('does NOT flag ddo_shift_hours drift (flat-12 noise excluded)', () => {
    const dets = [det({ id: 'e', ddo_shift_hours: 12, duty_ds_start: '10:00:00', duty_ds_end: '20:00:00' })] // 10h window
    const { dq } = computeManpowerRollup(dets, new Map([['e', [idof({ shift: 'ds', hours: 10 })]]]), new Map(), REF, MCDO_CONFIG)
    // window (10h) matches IDOF (10h) → no hours_drift; and ddo mismatch is intentionally not flagged
    expect(dq).toHaveLength(0)
  })

  it('computes reliever aggregate by ratio and vacancy from slots', () => {
    const dets = [
      det({ id: 'a', reliever_ratio: '5:1', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
      det({ id: 'b', reliever_ratio: '4:1', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    ]
    const idofs = new Map([
      ['a', [idof({ shift: 'ns', count: 1 })]],
      ['b', [idof({ shift: 'ns', count: 1 })]],
    ])
    const slots = new Map<string, GuardSlot[]>([
      ['a', [{ detachment_id: 'a', slot_number: 1, guard_name: 'Juan', guard_phone: '0917', employee_id: 'e1' }, { detachment_id: 'a', slot_number: 2, guard_name: null, guard_phone: null, employee_id: null }]],
    ])
    const { agg, perStore } = computeManpowerRollup(dets, idofs, slots, REF, MCDO_CONFIG)
    expect(agg.relieverByRatio.find((r) => r.ratio === '5:1')!.reliever).toBeCloseTo(0.2) // 1 NS/day ÷ 5
    expect(agg.relieverByRatio.find((r) => r.ratio === '4:1')!.reliever).toBeCloseTo(0.25) // 1 NS/day ÷ 4
    expect(agg.slotsTotal).toBe(2) // required posts: 1 NS each
    expect(agg.slotsFilled).toBe(2) // a slot is filled iff its ROW exists (#2448): the all-null row is a slot whose name and phone are hidden
    expect(agg.vacancies).toBe(1) // store b requires 1 and has none; a's surplus slot does not cancel it
    expect(perStore.find((s) => s.id === 'a')!.guards).toEqual([{ name: 'Juan', phone: '0917' }, { name: '(no name)', phone: null }])
  })

  it('a name-less slot (a phone, NULL name: migration B) counts as filled and reads "(no name)", never dropped or crashing, whether its phone is readable or hidden', () => {
    // slot 2's phone is hidden from this viewer (an SA of another client, #2448): hiding it must not make the slot look vacant
    const slots = new Map<string, GuardSlot[]>([
      ['a', [{ detachment_id: 'a', slot_number: 5, guard_name: null, guard_phone: '09171234567', employee_id: null }, { detachment_id: 'a', slot_number: 2, guard_name: null, guard_phone: null, employee_id: null }]],
    ])
    const { agg, perStore } = computeManpowerRollup([det({ id: 'a' })], new Map(), slots, REF, MCDO_CONFIG)
    expect(agg.slotsFilled).toBe(1) // slot 5 is the reliever, not a line post; the all-null slot 2 row still counts
    expect(agg.vacancies).toBe(0) // the store requires no posts
    expect(perStore[0].guards).toEqual([{ name: '(no name)', phone: null }, { name: '(no name)', phone: '09171234567' }])
  })

  it('roster fill is slots filled against REQUIRED posts: a store requiring 2 with one occupied slot is 1/2, one vacancy (not 1/1, 0)', () => {
    const slot = (detachment_id: string, slot_number: number): GuardSlot => ({ detachment_id, slot_number, guard_name: 'Juan', guard_phone: null, employee_id: null })
    const dets = [det({ id: 'a' }), det({ id: 'b' }), det({ id: 'c' })]
    const idofs = new Map([
      ['a', [idof({ shift: 'ds', count: 2 })]], // requires 2, one occupied line slot
      ['b', [idof({ shift: 'ds', count: 1 })]], // requires 1, over-filled with 3: must not cancel a's vacancy
      ['c', [idof({ shift: 'ds', count: 1 })]], // requires 1, only the reliever slot 5 is occupied: still vacant
    ])
    const slots = new Map<string, GuardSlot[]>([
      ['a', [slot('a', 1)]],
      ['b', [slot('b', 1), slot('b', 2), slot('b', 3)]],
      ['c', [slot('c', 5)]],
    ])
    const { agg, perStore } = computeManpowerRollup(dets, idofs, slots, REF, MCDO_CONFIG)
    const by = (id: string) => perStore.find((s) => s.id === id)!
    expect(by('a')).toMatchObject({ slotsTotal: 2, slotsFilled: 1, vacancies: 1 })
    expect(by('b')).toMatchObject({ slotsTotal: 1, slotsFilled: 3, vacancies: 0 })
    expect(by('c')).toMatchObject({ slotsTotal: 1, slotsFilled: 0, vacancies: 1 })
    expect(by('c').guards).toHaveLength(1) // the reliever row still lists as an assigned guard
    expect(agg).toMatchObject({ slotsTotal: 4, slotsFilled: 4, vacancies: 2 })
  })

  it('carries raw detachment area onto each StoreRollup row', () => {
    const d1 = det({ id: 'd1', name: 'Store A', area: 'Region 3', duty_ds_start: '08:00:00', duty_ds_end: '17:00:00' })
    const { perStore } = computeManpowerRollup([d1], new Map(), new Map(), REF, MCDO_CONFIG)
    expect(perStore[0].area).toBe('Region 3')
    expect(perStore[0].region).toBe('Region 3')
  })
})

describe('computeManpowerRollup — PS basis + brand', () => {
  it('classifies store basis: window > idof > none', () => {
    const dets = [
      det({ id: 'w', name: 'Skechers Tacloban', duty_ds_start: '10:00:00', duty_ds_end: '22:00:00' }),
      det({ id: 'i', name: 'Planet Sports Nuvali' }),
      det({ id: 'n', name: 'Hollister - Mall of Asia' }),
    ]
    const idofs = new Map([
      ['w', [idof({ shift: 'ds' })]],
      ['i', [idof({ shift: 'ds' })]],
      ['n', [] as IdofEntry[]],
    ])
    const { perStore } = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(perStore.find((s) => s.id === 'w')!.basis).toBe('window')
    expect(perStore.find((s) => s.id === 'i')!.basis).toBe('idof')
    expect(perStore.find((s) => s.id === 'n')!.basis).toBe('none')
  })

  it('derives brand via the config matcher (null for McDo)', () => {
    const dets = [det({ id: 'b', name: 'Footlocker SM Iloilo' })]
    const idofs = new Map([['b', [idof({ shift: 'ds' })]]])
    const ps = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(ps.perStore[0].brand).toBe('Foot Locker')
    const mcdo = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(mcdo.perStore[0].brand).toBeNull()
  })

  it('excludes no-auth-data stores from relieverByRatio under fallback basis only', () => {
    const dets = [
      det({ id: 'ok', reliever_ratio: '5:1' }),
      det({ id: 'none', reliever_ratio: '5:1' }),
    ]
    const idofs = new Map([['ok', [idof({ shift: 'ds' })]], ['none', [] as IdofEntry[]]])
    const ps = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(ps.agg.relieverByRatio.find((r) => r.ratio === '5:1')!.stores).toBe(1)
    // windows-only client keeps the old behavior (both counted) — parity
    const mcdo = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(mcdo.agg.relieverByRatio.find((r) => r.ratio === '5:1')!.stores).toBe(2)
  })

  it('classifies a windowless McDo store with a live IDOF post as basis none (windows-only derives no rows)', () => {
    const dets = [det({ id: 'wl', name: 'McDo Windowless' })]
    const idofs = new Map([['wl', [idof({ shift: 'ds' })]]])
    const { perStore } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(perStore.find((s) => s.id === 'wl')!.basis).toBe('none')
  })
})

describe('computeManpowerRollup — config-driven DQ (PS)', () => {
  it('flags a night IDOF post on a day-only client (and not on McDo)', () => {
    const dets = [det({ id: 'ni', name: 'PS NightIdof' })]
    const idofs = new Map([['ni', [idof({ shift: 'ns' })]]])
    const ps = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(ps.dq.find((x) => x.kind === 'night_idof_dayonly')).toMatchObject({ detId: 'ni', shift: 'night' })
    const mcdo = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(mcdo.dq.find((x) => x.kind === 'night_idof_dayonly')).toBeUndefined()
  })

  // Catches (#604): a night post reduced mid-week staying in "To fix" (with its Fix button) until Sunday, so a second
  // reduction could be filed. Its "no saved times" twin offers the same reduction, so it has to go at the same time.
  it('a night post reduced from the reference date is no longer a problem on a day-only client', () => {
    const nightKinds = (rows: IdofEntry[], ref = REF) =>
      computeManpowerRollup([det({ id: 'ni' })], new Map([['ni', rows]]), new Map(), ref, PS_CONFIG)
        .dq.filter((x) => x.shift === 'night').map((x) => x.kind)
    const post = idof({ shift: 'ns' })
    const cut = (start_date: string) => idof({ shift: 'ns', request_type: 'decrease', start_date })
    expect(nightKinds([post, cut(REF)])).toEqual([])
    // the reduction starts tomorrow: the post is still live today
    expect(nightKinds([post, cut('2026-07-02')])).toEqual(['idof_no_window', 'night_idof_dayonly'])
    // a Monday-Friday post seen on a Saturday is still there next week
    const weekdays = { ...post, sat_ns_count: 0, sun_ns_count: 0 }
    expect(nightKinds([weekdays], '2026-07-04')).toEqual(['idof_no_window', 'night_idof_dayonly'])
  })

  it('flags no_idof only for fallback-basis stores with neither windows nor IDOF', () => {
    const dets = [
      det({ id: 'n1' }),                                                              // neither → no_idof
      det({ id: 'w1', duty_ds_start: '10:00:00', duty_ds_end: '22:00:00' }),          // windowed, no idof → window_no_idof (NOT no_idof)
    ]
    const idofs = new Map([['n1', [] as IdofEntry[]], ['w1', [] as IdofEntry[]]])
    const ps = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(ps.dq.filter((x) => x.kind === 'no_idof').map((x) => x.detId)).toEqual(['n1'])
    expect(ps.dq.find((x) => x.detId === 'w1' && x.kind === 'window_no_idof')).toBeTruthy()
    const mcdo = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(mcdo.dq.find((x) => x.kind === 'no_idof')).toBeUndefined()
  })

  it('flags nonstandard_hours against the data-derived dominant rate (IDOF-basis stores only)', () => {
    const dets = [
      det({ id: 's1' }), det({ id: 's2' }), det({ id: 's3' }),   // 12h — dominant
      det({ id: 's4' }),                                          // 8h — flagged
      det({ id: 's5', duty_ds_start: '10:00:00', duty_ds_end: '18:00:00' }), // windowed 8h — hours_drift path, NOT nonstandard_hours
    ]
    const idofs = new Map([
      ['s1', [idof({ shift: 'ds', hours: 12 })]],
      ['s2', [idof({ shift: 'ds', hours: 12 })]],
      ['s3', [idof({ shift: 'ds', hours: 12 })]],
      ['s4', [idof({ shift: 'ds', hours: 8 })]],
      ['s5', [idof({ shift: 'ds', hours: 12 })]],
    ])
    const saByDet = new Map([['s4', [{ name: 'Cruz, Juan D.', employeeId: 'e4' }]]])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG, saByDet)
    const flagged = dq.filter((x) => x.kind === 'nonstandard_hours')
    expect(flagged.map((x) => x.detId)).toEqual(['s4'])
    expect(flagged[0].detail).toContain('8h')
    expect(flagged[0].detail).toContain('12h')
    // nonstandard_hours is built via the IdofBasisEntry post-pass, not the
    // per-detachment loop — confirm saRefs threads through that path too.
    expect(flagged[0].saRefs).toEqual([{ name: 'Cruz, Juan D.', employeeId: 'e4' }])
  })

  it('emits no nonstandard_hours when all IDOF-basis rates agree', () => {
    const dets = [det({ id: 'u1' }), det({ id: 'u2' })]
    const idofs = new Map([
      ['u1', [idof({ shift: 'ds', hours: 12 })]],
      ['u2', [idof({ shift: 'ds', hours: 12 })]],
    ])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    expect(dq.filter((x) => x.kind === 'nonstandard_hours')).toEqual([])
  })

  it('does not flag nonstandard_hours for night rates on a day-only client (night is skipped)', () => {
    const dets = [
      det({ id: 'd1' }), det({ id: 'd2' }),      // day 12h — dominant day rate
      det({ id: 'nite', name: 'PS NightOnly' }), // night-only IDOF at an odd rate
    ]
    const idofs = new Map([
      ['d1', [idof({ shift: 'ds', hours: 12 })]],
      ['d2', [idof({ shift: 'ds', hours: 12 })]],
      ['nite', [idof({ shift: 'ns', hours: 8 })]],
    ])
    const { dq } = computeManpowerRollup(dets, idofs, new Map(), REF, PS_CONFIG)
    // the night-only store is surfaced as night_idof_dayonly, NOT nonstandard_hours
    expect(dq.find((x) => x.detId === 'nite' && x.kind === 'nonstandard_hours')).toBeUndefined()
    expect(dq.find((x) => x.detId === 'nite' && x.kind === 'night_idof_dayonly')).toBeTruthy()
    // every nonstandard_hours flag carries the correct shift
    expect(dq.filter((x) => x.kind === 'nonstandard_hours').every((x) => x.shift === 'day')).toBe(true)
  })
})

// A saved-count store (active, no permanent IDOF, saved 2/0) under the fallback basis, no duty windows.
describe('computeManpowerRollup — saved-count stores', () => {
  const run = () => computeManpowerRollup([{ ...det({ id: 'sc', name: 'PS Saved', status: 'operational' }), ds_count: 2, ns_count: 0 }], new Map(), new Map(), REF, PS_CONFIG)

  // Catches (#2336): the rollup reading 0 authorized DS for a saved-count store.
  it("a saved-count store's authorized DS counts in the rollup", () => {
    const row = run().perStore[0]
    expect(row.hasDayPostIdof).toBe(true)
    expect(row.authDayToday).toBe(2)
  })

  // Catches: the stand-in hiding the nudge to file a guard order.
  it('the no-IDOF data-quality item still fires for it', () => {
    const item = run().dq.find((i) => i.kind === 'no_idof')
    expect(item?.detail).toBe("No IDOF entries — counts come from the store's saved guard counts")
  })

  // Catches: the stand-in's hours_per_day leaking into hours as a fake 12h rate (the "default hours" assertion alone cannot).
  it('a saved-count store gets no hours_drift item and no idofBasisRates entry', () => {
    const kinds = run().dq.map((i) => i.kind)
    expect(kinds).not.toContain('hours_drift')
    expect(kinds).not.toContain('nonstandard_hours')
  })

  // The same store on the windows-only (McDo) config (#2385).
  const runMcdo = (over: Parameters<typeof det>[0] = {}) =>
    computeManpowerRollup([{ ...det({ id: 'sc', name: 'McDo Saved', status: 'operational', ...over }), ds_count: 2, ns_count: 0 }], new Map(), new Map(), REF, MCDO_CONFIG)

  // Catches (#2385): a McDo store that runs on its saved count with a window getting no nudge to file its guard order,
  // because the no_idof item was gated on the fallback basis.
  it('a windowed saved-count store of a windows-only client gets the no_idof nudge with the saved-count copy', () => {
    const item = runMcdo({ duty_ds_start: '08:00:00', duty_ds_end: '18:00:00' }).dq.find((i) => i.kind === 'no_idof')
    expect(item?.detail).toBe("No IDOF entries — counts come from the store's saved guard counts")
  })

  // Catches: the idof_no_window item telling the owner to fix an "IDOF post" that does not exist.
  it("a windowless saved-count store's idof_no_window copy does not claim an IDOF post", () => {
    const item = runMcdo().dq.find((i) => i.kind === 'idof_no_window' && i.shift === 'day')
    expect(item?.detail).toBe('Authorized day post (saved guard count, no IDOF) but no day shift times saved')
  })

  // Catches: the nudge widening to every windows-only store with no IDOF (today's behaviour must not change).
  it('a McDo store with no IDOF, no saved count and a window still gets no no_idof item', () => {
    const { dq } = computeManpowerRollup([det({ id: 'plain', duty_ds_start: '08:00:00', duty_ds_end: '18:00:00' })], new Map(), new Map(), REF, MCDO_CONFIG)
    expect(dq.find((i) => i.kind === 'no_idof')).toBeUndefined()
  })
})

describe('computeManpowerRollup — authorized man-hours from the ledger', () => {
  it('come from the ledger, not the duty window', () => {
    const dets = [det({ id: 'a', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })] // 12h window
    const idofs = new Map([['a', [idof({ shift: 'ds', count: 1, hours: 10 })]]]) // ledger line at 10h
    const { perStore, agg } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(perStore[0].authManHoursDay).toBe(10)
    expect(agg.authManHoursTotal).toBe(10)
    // Scheduled side is unchanged: window posts x window hours
    expect(perStore[0].dayHours).toBe(12)
    expect(agg.manHoursTotal).toBe(12)
  })

  it('today unchanged when windows and ledger agree', () => {
    const dets = [det({ id: 'a', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })]
    const idofs = new Map([['a', [idof({ shift: 'ds', count: 2, hours: 12 })]]])
    const { perStore } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(perStore[0].authManHoursDay).toBe(24)
  })

  it('a smaller decrease leaves the remainder (12h − 8h = 4)', () => {
    const dets = [det({ id: 'a', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })]
    const idofs = new Map([['a', [idof({ shift: 'ds', count: 1, hours: 12 }), idof({ shift: 'ds', count: 1, hours: 8, request_type: 'decrease' })]]])
    const { perStore, agg } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(perStore[0].authManHoursDay).toBe(4)
    expect(agg.authManHoursTotal).toBe(4)
  })
})

describe('computeManpowerRollup — includeTerminated', () => {
  const dets = [det({ id: 't', status: 'terminated', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })]
  const idofs = new Map([['t', [idof({ shift: 'ds' })]]])
  it('skips terminated stores by default', () => {
    const { perStore } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG)
    expect(perStore.map((s) => s.id)).toEqual([])
  })
  it('keeps terminated stores with { includeTerminated: true }', () => {
    const { perStore } = computeManpowerRollup(dets, idofs, new Map(), REF, MCDO_CONFIG, undefined, { includeTerminated: true })
    expect(perStore.map((s) => s.id)).toEqual(['t'])
  })
})

describe('computeManpowerRollup — windowState', () => {
  it('classifies each shift pair as complete / partial / blank', () => {
    const dets = [det({ id: 'w', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '' })]
    const { perStore } = computeManpowerRollup(dets, new Map([['w', [] as IdofEntry[]]]), new Map(), REF, MCDO_CONFIG)
    expect(perStore[0].windowState).toEqual({ day: 'complete', night: 'partial' })
    const blank = computeManpowerRollup([det({ id: 'b' })], new Map([['b', [] as IdofEntry[]]]), new Map(), REF, MCDO_CONFIG)
    expect(blank.perStore[0].windowState).toEqual({ day: 'blank', night: 'blank' })
  })
})
