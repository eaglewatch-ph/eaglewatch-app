import { describe, it, expect } from 'vitest'
import type { IdofEntry } from '@/types/master-lists'
import {
  buildShiftRows,
  summarize,
  computeShiftCount,
  type ShiftCountInput,
} from '../shift-count'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'

function det(over: Partial<ShiftCountInput>): ShiftCountInput {
  return {
    id: over.id ?? crypto.randomUUID(),
    name: over.name ?? 'McDo Test',
    city: over.city ?? null,
    area: over.area ?? 'NCR',
    status: over.status ?? 'single_post',
    ds_count: over.ds_count ?? null,
    ns_count: over.ns_count ?? null,
    start_date: over.start_date ?? null,
    duty_ds_start: over.duty_ds_start ?? null,
    duty_ds_end: over.duty_ds_end ?? null,
    duty_ns_start: over.duty_ns_start ?? null,
    duty_ns_end: over.duty_ns_end ?? null,
  }
}

describe('buildShiftRows', () => {
  it('emits one row per existing window; standard 12h day + 12h night store', () => {
    const rows = buildShiftRows([
      det({ id: 'a', name: 'A', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    ], MCDO_CONFIG)
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.shift === 'day')).toMatchObject({ hours: 12, window: '06:00-18:00' })
    expect(rows.find((r) => r.shift === 'night')).toMatchObject({ hours: 12, window: '18:00-06:00' })
  })

  it('handles a store that is 10h day + 12h night (mixed lengths)', () => {
    const rows = buildShiftRows([
      det({ duty_ds_start: '10:00:00', duty_ds_end: '20:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    ], MCDO_CONFIG)
    expect(rows.find((r) => r.shift === 'day')!.hours).toBe(10)
    expect(rows.find((r) => r.shift === 'night')!.hours).toBe(12)
  })

  it('does NOT emit a day post when the store has no day window (phantom shift excluded)', () => {
    const rows = buildShiftRows([
      // night-only store (e.g. McDo Greenhills) — day window absent
      det({ name: 'Greenhills', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    ], MCDO_CONFIG)
    expect(rows).toHaveLength(1)
    expect(rows[0].shift).toBe('night')
  })

  it('skips terminated detachments entirely', () => {
    const rows = buildShiftRows([
      det({ status: 'terminated', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
    ], MCDO_CONFIG)
    expect(rows).toHaveLength(0)
  })

  it('handles past-midnight night windows', () => {
    const rows = buildShiftRows([det({ duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' })], MCDO_CONFIG)
    expect(rows[0].hours).toBe(10)
  })
})

describe('summarize', () => {
  it('splits by region + shift + hours and totals posts; distinct stores counts each store once', () => {
    const { summary } = computeShiftCount([
      det({ id: '1', area: 'NCR',   duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }), // NCR 12d + 12n
      det({ id: '2', area: 'NCR',   duty_ds_start: '10:00:00', duty_ds_end: '20:00:00' }), // NCR 10d
      det({ id: '3', area: 'Luzon', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }), // R3 10n
    ], MCDO_CONFIG)
    expect(summary.totalPosts).toBe(4)
    expect(summary.distinctStores).toBe(3)
    expect(summary.hoursPresent).toEqual([12, 10])

    const ncr = summary.regions.find((r) => r.region === 'NCR')!
    expect(ncr.byHours.get(12)).toEqual({ day: 1, night: 1 })
    expect(ncr.byHours.get(10)).toEqual({ day: 1, night: 0 })
    expect(ncr.totalPosts).toBe(3)

    const r3 = summary.regions.find((r) => r.region === 'Region 3')!
    expect(r3.byHours.get(10)).toEqual({ day: 0, night: 1 })
    expect(r3.totalPosts).toBe(1)

    const combined = summary.regions.find((r) => r.region === 'Combined')!
    expect(combined.byHours.get(12)).toEqual({ day: 1, night: 1 })
    expect(combined.byHours.get(10)).toEqual({ day: 1, night: 1 })
    expect(combined.totalPosts).toBe(4)
  })

  it('a terminated detachment with windows is in neither distinctStores nor any post count (the cohort pin at this layer)', () => {
    const { summary } = computeShiftCount([
      det({ id: '1', area: 'NCR', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' }),
      det({ id: 'gone', area: 'NCR', status: 'terminated', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00', duty_ns_start: '18:00:00', duty_ns_end: '06:00:00' }),
    ], MCDO_CONFIG)
    expect(summary.distinctStores).toBe(1)
    expect(summary.totalPosts).toBe(1)
    expect(summary.regions.find((r) => r.region === 'Combined')!.byHours.get(12)).toEqual({ day: 1, night: 0 })
  })

  it('always returns NCR, Region 3, Combined in order even when empty', () => {
    const { summary } = computeShiftCount([], MCDO_CONFIG)
    expect(summary.regions.map((r) => r.region)).toEqual(['NCR', 'Region 3', 'Combined'])
    expect(summary.totalPosts).toBe(0)
    expect(summary.distinctStores).toBe(0)
  })
})

const REF = '2026-07-01'

/** Minimal flat permanent-increase day IDOF. */
function dayIdof(hours = 12): IdofEntry {
  const dow = Object.fromEntries(
    ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [
      [`${d}_ds_count`, 1], [`${d}_ns_count`, 0],
    ]),
  )
  return {
    request_type: 'increase', post_type: 'permanent',
    start_date: '2020-01-01', end_date: null,
    hours_per_day: hours, ...dow,
  } as unknown as IdofEntry
}

/** Minimal flat permanent-increase night IDOF. */
function nightIdof(hours = 12): IdofEntry {
  const dow = Object.fromEntries(
    ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [
      [`${d}_ds_count`, 0], [`${d}_ns_count`, 1],
    ]),
  )
  return {
    request_type: 'increase', post_type: 'permanent',
    start_date: '2020-01-01', end_date: null,
    hours_per_day: hours, ...dow,
  } as unknown as IdofEntry
}

describe('buildShiftRows — windows-first-idof-fallback basis (PS)', () => {
  it('derives an idof-basis day row for a det with no windows but a live day IDOF', () => {
    const d = det({ id: 'ps1', name: 'PS NoWindow', area: 'Visayas' })
    const rows = buildShiftRows([d], PS_CONFIG, new Map([['ps1', [dayIdof()]]]), REF)
    expect(rows).toEqual([{
      detachmentId: 'ps1', store: 'PS NoWindow', city: null, region: 'Visayas',
      shift: 'day', hours: 12, window: null, basis: 'idof',
    }])
  })

  it('a det WITH any window behaves exactly as windows-only (no IDOF mixing)', () => {
    const d = det({ id: 'ps2', area: 'NCR', duty_ds_start: '10:00:00', duty_ds_end: '22:00:00' })
    const rows = buildShiftRows([d], PS_CONFIG, new Map([['ps2', [dayIdof(10)]]]), REF)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ shift: 'day', hours: 12, window: '10:00-22:00', basis: 'window' })
  })

  it('a det with neither windows nor IDOF emits no rows', () => {
    expect(buildShiftRows([det({ id: 'ps3' })], PS_CONFIG, new Map(), REF)).toEqual([])
  })

  it('windows-only basis (McDo) ignores IDOFs entirely for windowless dets', () => {
    const d = det({ id: 'm1' })
    expect(buildShiftRows([d], MCDO_CONFIG, new Map([['m1', [dayIdof()]]]), REF)).toEqual([])
  })

  it('a day-windowed det with a separate night IDOF derives NO idof row (per-detachment window-wins)', () => {
    const d = det({ id: 'ps5', area: 'NCR', duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })
    const rows = buildShiftRows([d], PS_CONFIG, new Map([['ps5', [nightIdof()]]]), REF)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ shift: 'day', window: '06:00-18:00', basis: 'window' })
    expect(rows.some((r) => r.basis === 'idof')).toBe(false)
  })
})

describe('summarize — PS regions', () => {
  it('returns the four PS regions + Combined in config order even when empty', () => {
    const { summary } = computeShiftCount([], PS_CONFIG)
    expect(summary.regions.map((r) => r.region)).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Combined'])
  })

  it('appends an unconfigured region (Other) before Combined', () => {
    const d = det({ id: 'ps4', area: 'Region 3', duty_ds_start: '10:00:00', duty_ds_end: '22:00:00' })
    const { summary } = computeShiftCount([d], PS_CONFIG)
    expect(summary.regions.map((r) => r.region)).toEqual(['NCR', 'Luzon', 'Visayas', 'Mindanao', 'Other', 'Combined'])
    expect(summary.regions.find((r) => r.region === 'Other')!.totalPosts).toBe(1)
  })
})
