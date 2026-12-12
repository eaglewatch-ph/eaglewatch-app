// Page-size regression for the DTR / DMC grids (10-16 finding: 69% of a 6.5 MB RSC payload was
// SoundoffSummary detail objects shipped for EVERY cell; #1512 cut that to ids, loaded on click).
// Builds a worst-case period with the shared cell code the three grid pages use
// (buildSoundoffSlots -> slotSoundoffIds -> buildDmcDayCell): 280 guards x 15 days, a Start and an
// End each, then asserts the serialized cells carry only ids/flags and stay under a byte budget.
import { describe, it, expect } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import { buildDmcDayCell, type DmcCellEntry } from '../build-day-cell'
import { buildSoundoffSlots, slotSoundoffIds, type SlotSoundoff } from '../soundoff-slots'
import type { DmcDayCell, DmcGuardRow } from '../cell-types'

const GUARDS = 280
const DAYS = 15
const PERIOD_START = '2026-10-01'
const DET = 'det-0001'

function synthetic() {
  const dates = Array.from({ length: DAYS }, (_, i) => addDaysPHT(PERIOD_START, i))
  const soundoffs: SlotSoundoff[] = []
  const entries = new Map<string, Map<string, DmcCellEntry>>()
  for (let g = 0; g < GUARDS; g++) {
    const guardId = `guard-${String(g).padStart(4, '0')}-0000-4000-8000-000000000000`
    const byDate = new Map<string, DmcCellEntry>()
    for (const d of dates) {
      // 08:00 PHT start, 20:00 PHT end, same store.
      soundoffs.push(
        { id: `so-s-${g}-${d}`, guard_id: guardId, detachment_id: DET, type: 'start', submitted_at: `${d}T00:00:00.000Z` },
        { id: `so-e-${g}-${d}`, guard_id: guardId, detachment_id: DET, type: 'end', submitted_at: `${d}T12:00:00.000Z` },
      )
      byDate.set(d, {
        id: `dtr-${g}-${d}`, store_id: 'store-0001', time_in: `${d}T00:00:00+00:00`, time_out: `${d}T12:00:00+00:00`, hours_worked: 12, hours_rendered: 12, is_extension: false, status: 'present',
        shift: 'DS', confirmed_at: null, confirmed_by: null, manually_edited_at: null, manually_edited_by: null,
        edit_reason_code: null, edit_reason_detail: null, flag_type: null, source: 'soundoff', updated_at: `${d}T12:00:00.123456+00:00`,
      })
    }
    entries.set(guardId, byDate)
  }
  return { dates, soundoffs, entries }
}

function buildGuards() {
  const { dates, soundoffs, entries } = synthetic()
  const slots = buildSoundoffSlots(soundoffs)
  const guards: DmcGuardRow[] = []
  for (const [guardId, byDate] of entries) {
    const days: Record<string, DmcDayCell> = {}
    for (const d of dates) {
      const e = byDate.get(d)
      days[d] = e ? buildDmcDayCell(e, slotSoundoffIds(slots, guardId, d, DET), new Map()) : null
    }
    guards.push({ guardId, guardName: `Guard ${guardId.slice(6, 10)}`, days, totalHours: DAYS * 12 })
  }
  return guards
}

// Measured 2026-10-19: 280 guards x 15 days x 2 sound-offs = 4200 cells -> 1,741,971 bytes of JSON
// (~415 B/cell). Budget = measured + ~25%. The pre-#1512 shape (full SoundoffSummary per sound-off)
// is several times this, so a regression to details-per-cell fails loudly.
// re-baselined 2026-12-05, owner, PR #3113 R1-B1 (+rev per cell; old Oct-19 baseline was stale): same synthetic period, 2,237,571 bytes.
const MEASURED_BYTES = 2_237_571
const BUDGET_BYTES = Math.round(MEASURED_BYTES * 1.25)

describe('DTR / DMC grid cell payload', () => {
  const guards = buildGuards()
  const json = JSON.stringify(guards)

  it('builds a cell for every (guard, day) and links both sound-offs by id', () => {
    expect(guards).toHaveLength(GUARDS)
    for (const g of guards) {
      for (const cell of Object.values(g.days)) {
        expect(cell?.soundoffIds.start).toMatch(/^so-s-/)
        expect(cell?.soundoffIds.end).toMatch(/^so-e-/)
      }
    }
  })

  it('carries only ids and flags: no SoundoffSummary detail objects', () => {
    const allowedCellKeys = [
      'confirmed', 'confirmedAt', 'confirmedByName', 'darConflict', 'editReasonCode', 'editReasonDetail',
      'edited', 'editedAt', 'editedByName', 'entryId', 'flagType', 'hours', 'isExtension', 'rev', 'shift',
      'soundoffIds', 'source', 'status', 'storeId', 'timeIn', 'timeOut',
    ]
    for (const g of guards) {
      for (const cell of Object.values(g.days)) {
        expect(Object.keys(cell!).sort()).toEqual(allowedCellKeys)
        expect(Object.keys(cell!.soundoffIds).sort()).toEqual(['dayOff', 'end', 'start'])
        for (const v of Object.values(cell!.soundoffIds)) expect(v === null || typeof v === 'string').toBe(true)
      }
    }
    // The fields a SoundoffSummary adds (lib/dmc/cell-types.ts) must never reappear in a cell.
    for (const detailKey of ['photoUrl', 'photoSource', 'latitude', 'longitude', 'submittedById', 'submittedByName',
      'lastEditedById', 'prior', 'extensionDetail', 'undertimeDetail', 'minutesPastEnd', 'photoReused']) {
      expect(json).not.toContain(`"${detailKey}"`)
    }
  })

  // R2-B1: the confirm dialog pins the row it showed. Revisions a microsecond apart must differ; the same revision must give the same token whichever loader's timestamp format delivered it
  it('rev tells apart revisions inside one millisecond and agrees across timestamp formats', () => {
    const base: DmcCellEntry = {
      id: 'dtr-1', store_id: 'store-0001', time_in: null, time_out: null, hours_worked: 12, hours_rendered: 12, is_extension: false, status: 'present',
      shift: 'DS', confirmed_at: null, confirmed_by: null, manually_edited_at: null, manually_edited_by: null,
      edit_reason_code: null, edit_reason_detail: null, flag_type: null, source: 'soundoff', updated_at: null,
    }
    const revOf = (updated_at: string) => buildDmcDayCell({ ...base, updated_at }, { start: null, end: null, dayOff: null }, new Map()).rev
    const t0 = '2026-09-22T00:00:00.123456+00:00'
    expect(revOf(t0)).not.toBe(revOf('2026-09-22T00:00:00.123999+00:00'))
    expect(revOf(t0)).not.toBe(revOf('2026-09-22T00:00:00.123457+00:00'))
    expect(revOf(t0)).toBe(revOf('2026-09-22T00:00:00.123456Z'))
    expect(revOf(t0)).toBe(revOf('2026-09-22 00:00:00.123456+00'))
    expect(revOf('2026-09-22T00:00:00.12+00:00')).toBe(revOf('2026-09-22T00:00:00.120000+00:00')) // Postgres drops trailing zeros
    expect(revOf('2026-09-22T00:00:00+00:00')).toBe(revOf('2026-09-22T00:00:00.000000+00:00'))
    expect(Number.isSafeInteger(revOf(t0))).toBe(true)
    expect(buildDmcDayCell({ ...base, updated_at: null }, { start: null, end: null, dayOff: null }, new Map()).rev).toBeNull()
  })

  it(`stays under ${BUDGET_BYTES} bytes (measured ${MEASURED_BYTES} + 25%)`, () => {
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(BUDGET_BYTES)
  })
})
