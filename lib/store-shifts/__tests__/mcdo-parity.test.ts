// PR1 parity gate (spec §9): the McDo shift-count + manpower rollup must be
// byte-identical across the lib/store-shifts move + config refactor under the
// windows-only basis. The expected fixture is generated ONCE against the
// pre-refactor code (GEN_PARITY=1) and committed; the test then locks every
// subsequent refactor to it. Additive fields (basis, brand, …) are tolerated
// via subset projection; any changed/missing/reordered value fails.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import type { IdofEntry } from '@/types/master-lists'
import { computeShiftCount, type ShiftCountInput } from '../shift-count'
import { computeManpowerRollup, type DetachmentRollupInput, type GuardSlot } from '../manpower-rollup'
import { MCDO_CONFIG } from '../clients'

const REF = '2026-07-01' // Wednesday — matches manpower-rollup.test.ts
const EXPECTED_PATH = path.join(__dirname, 'fixtures', 'mcdo-parity-expected.json')

type Det = DetachmentRollupInput & ShiftCountInput

function det(over: Partial<Det>): Det {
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

interface IdofOpts {
  count?: number
  shift?: 'ds' | 'ns'
  hours?: number
  request_type?: 'increase' | 'decrease'
  post_type?: 'permanent' | 'temporary'
  start_date?: string
  end_date?: string | null
}

/** Permanent-increase IDOF row with a flat count on every day (same factory
 *  shape as manpower-rollup.test.ts). */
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

/** Rich synthetic McDo universe: both regions, mixed hours, every current DQ
 *  kind, decrease + temporary rows, a terminated det, garbage ratio, vacancy. */
function buildInput() {
  const dets: Det[] = [
    det({ id: 'd01', name: 'McDo Baseline', area: 'NCR', city: 'Manila', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    det({ id: 'd02', name: 'McDo TenHour', area: 'NCR', duty_ds_start: '10:00:00', duty_ds_end: '20:00:00' }),
    det({ id: 'd03', name: 'McDo NightDrift', area: 'Luzon', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }),
    det({ id: 'd04', name: 'McDo PhantomWindow', area: 'NCR', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
    det({ id: 'd05', name: 'McDo IdofNoWindow', area: 'Luzon' }),
    det({ id: 'd06', name: 'McDo Terminated', status: 'terminated', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
    det({ id: 'd07', name: 'McDo Silent', area: 'NCR', reliever_ratio: '4:1' }),
    det({ id: 'd08', name: 'McDo DoubleDay', area: 'Luzon', reliever_ratio: '4:1', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
    det({ id: 'd09', name: 'McDo Decrease', area: 'NCR', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    det({ id: 'd10', name: 'McDo MultiRate', area: 'Luzon', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
    det({ id: 'd11', name: 'McDo NullArea', area: null, duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    det({ id: 'd12', name: 'McDo BadRatio', area: 'NCR', reliever_ratio: 'abc', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
  ]
  const idofs = new Map<string, IdofEntry[]>([
    ['d01', [idof({ shift: 'ds' }), idof({ shift: 'ns' })]],
    ['d02', [idof({ shift: 'ds', hours: 10 })]],
    ['d03', [idof({ shift: 'ns', hours: 12 })]], // 10h window vs 12h IDOF → hours_drift
    ['d04', []],                                 // window, no IDOF → window_no_idof
    ['d05', [idof({ shift: 'ns' })]],            // IDOF, no window → idof_no_window
    ['d06', [idof({ shift: 'ds' })]],            // terminated — ignored entirely
    ['d08', [idof({ shift: 'ds', count: 2 })]],
    ['d09', [idof({ shift: 'ds', count: 2 }), idof({ shift: 'ds', count: 1, request_type: 'decrease' }), idof({ shift: 'ns' }), idof({ shift: 'ds', post_type: 'temporary' })]],
    ['d10', [idof({ shift: 'ds', hours: 12 }), idof({ shift: 'ds', hours: 10 })]], // two rates → drift
    ['d11', [idof({ shift: 'ns' })]],
    ['d12', [idof({ shift: 'ds' })]],
  ])
  const slots = new Map<string, GuardSlot[]>([
    ['d01', [
      { detachment_id: 'd01', slot_number: 1, guard_name: 'Juan Cruz', guard_phone: '0917', employee_id: 'e1' },
      { detachment_id: 'd01', slot_number: 2, guard_name: null, guard_phone: null, employee_id: null },
    ]],
    ['d07', [{ detachment_id: 'd07', slot_number: 1, guard_name: '  ', guard_phone: null, employee_id: null }]],
    ['d08', [
      { detachment_id: 'd08', slot_number: 2, guard_name: 'B Guard', guard_phone: null, employee_id: 'e3' },
      { detachment_id: 'd08', slot_number: 1, guard_name: 'A Guard', guard_phone: '0918', employee_id: 'e2' },
    ]],
  ])
  return { dets, idofs, slots }
}

/** JSON-stable form: Maps → {__map: [...entries]} (insertion order preserved). */
function stable(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, val) => (val instanceof Map ? { __map: [...val.entries()] } : val)))
}

/** Recursively project `actual` onto the key-shape of `expected` so ADDITIVE
 *  fields (Task 7 adds basis/brand) are tolerated while changed, missing, or
 *  reordered values still fail. Array lengths must match exactly. */
function projectOnto(expected: unknown, actual: unknown): unknown {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return actual
    return expected.map((e, i) => projectOnto(e, actual[i]))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return actual
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(expected)) {
      out[k] = projectOnto(
        (expected as Record<string, unknown>)[k],
        (actual as Record<string, unknown>)[k],
      )
    }
    return out
  }
  return actual
}

function computeCurrent() {
  const { dets, idofs, slots } = buildInput()
  const { rows, summary } = computeShiftCount(dets, MCDO_CONFIG)
  const rollup = computeManpowerRollup(dets, idofs, slots, REF, MCDO_CONFIG)
  return stable({ rows, summary, rollup })
}

describe('McDo parity gate (windows-only basis)', () => {
  it('matches the committed pre-refactor fixture exactly', () => {
    const actual = computeCurrent()
    if (process.env.GEN_PARITY === '1' && !fs.existsSync(EXPECTED_PATH)) {
      fs.mkdirSync(path.dirname(EXPECTED_PATH), { recursive: true })
      fs.writeFileSync(EXPECTED_PATH, JSON.stringify(actual, null, 2) + '\n')
    }
    const expected = JSON.parse(fs.readFileSync(EXPECTED_PATH, 'utf8'))
    expect(projectOnto(expected, actual)).toEqual(expected)
  })
})
