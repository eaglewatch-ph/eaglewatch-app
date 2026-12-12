import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import { buildAuthView, describeAuthAsOf, authDateLabel } from '../auth-view'
import { computeManpowerRollup, type DetachmentRollupInput } from '../manpower-rollup'
import { MCDO_CONFIG } from '../clients'

// 2026-09-01 is a Tuesday (week Sun Aug 30 – Sat Sep 5); 2026-09-05 is a Saturday.
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const

interface IdofOpts {
  /** per-weekday counts, Sun..Sat (a number applies to every day) */
  counts?: number | number[]
  shift?: 'ds' | 'ns'
  hours?: number
  request_type?: 'increase' | 'decrease'
  post_type?: 'permanent' | 'temporary'
  start_date?: string
  end_date?: string | null
}

function idof(o: IdofOpts): IdofEntry {
  const counts = Array.isArray(o.counts) ? o.counts : Array(7).fill(o.counts ?? 1)
  const shift = o.shift ?? 'ds'
  const row: Record<string, unknown> = {
    request_type: o.request_type ?? 'increase',
    post_type: o.post_type ?? 'permanent',
    start_date: o.start_date ?? '2026-01-01',
    end_date: o.end_date ?? null,
    hours_per_day: o.hours ?? 12,
  }
  for (const s of ['ds', 'ns'] as const) {
    DOW.forEach((d, i) => { row[`${d}_${s}_count`] = s === shift ? counts[i] : 0 })
  }
  return row as unknown as IdofEntry
}

function det(id: string, over: Partial<DetachmentRollupInput> = {}): DetachmentRollupInput {
  return {
    id, name: `Store ${id}`, city: null, area: 'NCR', status: 'single_post', ds_count: null, ns_count: null, start_date: null,
    franchise_owner: null, reliever_ratio: '5:1', shift_cutoff_time: null, ddo_shift_hours: null,
    duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: null, duty_ns_end: null,
    ...over,
  }
}

const MON_FRI = [0, 1, 1, 1, 1, 1, 0]

function roll(
  dets: DetachmentRollupInput[],
  idofs: Record<string, IdofEntry[]>,
  refDate: string,
  opts?: { includeTerminated?: boolean },
) {
  const idofsByDet = new Map(Object.entries(idofs))
  const rollup = computeManpowerRollup(dets, idofsByDet, new Map(), refDate, MCDO_CONFIG, undefined, opts)
  return { rollup, idofsByDet }
}

const combined = <T extends { region: string }>(rows: T[]) => rows.find((r) => r.region === 'Combined')!

// A: permanent DS 1 guard Mon–Fri only since 2026-01-01
// B: permanent DS line starting Fri 2026-09-04
// C: permanent DS line ending Mon 2026-08-31
const weekDets = [det('A'), det('B'), det('C')]
const weekIdofs = {
  A: [idof({ counts: MON_FRI })],
  B: [idof({ start_date: '2026-09-04' })],
  C: [idof({ end_date: '2026-08-31' })],
}

describe('buildAuthView', () => {
  it('same-day posts vs weekly presence (Tue)', () => {
    const { rollup, idofsByDet } = roll(weekDets, weekIdofs, '2026-09-01')
    const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
    expect(combined(v.idofPosts).day).toBe(1) // A only
    expect(combined(v.idofPostsWeek).day).toBe(3) // A, B, C all have a post somewhere that week
  })

  it('weekend same-day vs weekly (Sat 2026-09-05)', () => {
    const { rollup, idofsByDet } = roll(weekDets, weekIdofs, '2026-09-05')
    const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-05', isToday: false })
    expect(combined(v.idofPosts).day).toBe(1) // B only (started Fri); A has 0 on Sat, C ended Mon
    expect(combined(v.idofPostsWeek).day).toBe(3) // weekly presence still includes A
    // the per-store rows agree with the same-day count
    expect(v.stores.find((s) => s.id === 'A')!.authDayToday).toBe(0)
    expect(v.stores.find((s) => s.id === 'B')!.authDayToday).toBe(1)
  })

  it('same-day posts are tallied per region too, keeping the display order', () => {
    const dets = [det('A'), det('R3', { area: 'Region 3' })]
    const { rollup, idofsByDet } = roll(dets, { A: [idof({})], R3: [idof({})] }, '2026-09-01')
    const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
    expect(v.idofPosts.map((p) => p.region)).toEqual(rollup.agg.idofPosts.map((p) => p.region))
    expect(v.idofPosts.find((p) => p.region === 'NCR')!.day).toBe(1)
    expect(v.idofPosts.find((p) => p.region === 'Region 3')!.day).toBe(1)
    expect(combined(v.idofPosts).day).toBe(2)
  })

  it('stores carry closedOn and closedSince counts them', () => {
    const dets = [det('A'), det('T', { status: 'terminated' })]
    const { rollup, idofsByDet } = roll(dets, { A: [idof({})], T: [idof({})] }, '2026-09-01', { includeTerminated: true })
    const v = buildAuthView({
      rollup, idofsByDet, asOf: '2026-09-01', isToday: false,
      closedOnById: new Map([['T', '2026-09-14']]),
    })
    expect(v.stores.find((s) => s.id === 'T')!.closedOn).toBe('2026-09-14')
    expect(v.stores.find((s) => s.id === 'A')!.closedOn).toBeNull()
    expect(v.closedSince).toBe(1)
    // the closed store still counts toward the as-of headcount
    expect(combined(v.idofPosts).day).toBe(2)
  })

  it('closedPeriod passes through (default 0)', () => {
    const { rollup, idofsByDet } = roll([det('A')], { A: [idof({})] }, '2026-09-01')
    expect(buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false, closedPeriod: 3 }).closedPeriod).toBe(3)
    expect(buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false }).closedPeriod).toBe(0)
  })

  it('undatedClosed passes through (default 0)', () => {
    const { rollup, idofsByDet } = roll([det('A')], { A: [idof({})] }, '2026-09-01')
    expect(buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false, undatedClosed: 2 }).undatedClosed).toBe(2)
    expect(buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false }).undatedClosed).toBe(0)
  })

  it('store rows carry the per-store authorized fields', () => {
    const { rollup, idofsByDet } = roll([det('A')], { A: [idof({ counts: 2, hours: 10 })] }, '2026-09-01')
    const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: true })
    expect(v.stores).toEqual([{
      id: 'A', name: 'Store A', region: 'NCR', area: 'NCR', brand: null, closedOn: null,
      authDayToday: 2, authNightToday: 0, authManHoursDay: 20, authManHoursNight: 0,
    }])
    expect(v.asOf).toBe('2026-09-01')
    expect(v.isToday).toBe(true)
  })

  it('exposes no byStore map — stores is the one per-store source', () => {
    const { rollup, idofsByDet } = roll(weekDets, weekIdofs, '2026-09-01')
    const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
    expect('byStore' in v).toBe(false)
  })

  describe('temporary note', () => {
    const tempIdofs = {
      D: [idof({ counts: 2 }), idof({ counts: 1, post_type: 'temporary' })], // permanent 2 + temp increase 1
      E: [idof({ counts: 1 }), idof({ counts: 1, post_type: 'temporary', request_type: 'decrease' })], // perm 1, temp reduce 1
    }

    it('counts augmentations, reductions and stores touched', () => {
      const { rollup, idofsByDet } = roll([det('D'), det('E')], tempIdofs, '2026-09-01')
      const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
      expect(v.temporary).toEqual({ augment: 1, reduce: 1, stores: 2 })
    })

    it('a temporary decrease larger than the permanent clamps to what it really removes', () => {
      const idofs = { F: [idof({ counts: 2 }), idof({ counts: 3, post_type: 'temporary', request_type: 'decrease' })] }
      const { rollup, idofsByDet } = roll([det('F')], idofs, '2026-09-01')
      const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
      expect(v.temporary).toEqual({ augment: 0, reduce: 2, stores: 1 })
    })

    it('no temporary lines → zeros', () => {
      const { rollup, idofsByDet } = roll([det('A')], { A: [idof({})] }, '2026-09-01')
      expect(buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false }).temporary)
        .toEqual({ augment: 0, reduce: 0, stores: 0 })
    })

    it('counts night-shift temporary lines, and a store once across both shifts', () => {
      const idofs = {
        N: [idof({ shift: 'ns', counts: 2 }), idof({ shift: 'ns', counts: 1, post_type: 'temporary' })],
        // M needs PERMANENT night posts for a night reduction to count: temporary = max(perm+temp,0) − max(perm,0)
        // (duty-utils.ts authorizedGdsForDateWithTemp), so a decrease with no permanent posts reduces nothing.
        M: [
          idof({ counts: 1 }), idof({ counts: 1, post_type: 'temporary' }),
          idof({ shift: 'ns', counts: 2 }), idof({ shift: 'ns', counts: 2, post_type: 'temporary', request_type: 'decrease' }),
        ],
      }
      const { rollup, idofsByDet } = roll([det('N'), det('M')], idofs, '2026-09-01')
      const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
      expect(v.temporary).toEqual({ augment: 2, reduce: 2, stores: 2 })
    })

    it('headline figures exclude temporary lines (permanent ledger hours only)', () => {
      const { rollup, idofsByDet } = roll([det('D'), det('E')], tempIdofs, '2026-09-01')
      const v = buildAuthView({ rollup, idofsByDet, asOf: '2026-09-01', isToday: false })
      // D: 2 × 12h, E: 1 × 12h — the temporary +1 / −1 never move it
      expect(combined(v.authManHours).cell.total).toBe(36)
      expect(v.stores.find((s) => s.id === 'D')!.authDayToday).toBe(2)
      expect(v.stores.find((s) => s.id === 'E')!.authDayToday).toBe(1)
    })
  })
})

describe('describeAuthAsOf', () => {
  it('reads "as of <date>" for a past date and "as of today (<date>)" for today', () => {
    expect(describeAuthAsOf({ asOf: '2026-09-01', isToday: false })).toBe('as of Sep 1, 2026')
    expect(describeAuthAsOf({ asOf: '2026-10-06', isToday: true })).toBe('as of today (Oct 6, 2026)')
  })

  it('builds on authDateLabel: shares the one date text', () => {
    expect(describeAuthAsOf({ asOf: '2026-09-01', isToday: false })).toBe(`as of ${authDateLabel('2026-09-01')}`)
    expect(describeAuthAsOf({ asOf: '2026-10-06', isToday: true })).toBe('as of today (Oct 6, 2026)')
  })
})

describe('authDateLabel', () => {
  it('formats the as-of date long', () => {
    expect(authDateLabel('2026-09-01')).toBe('Sep 1, 2026')
  })
})
