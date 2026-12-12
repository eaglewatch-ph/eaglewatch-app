// A report sits under the duty its VISIT started in; a legacy row (no inspected_at) under the duty it was filed in.
// The window is [start, nextStart): compared as instants, never as strings.
import { describe, expect, it } from 'vitest'
import { inspectionInDutyWindow } from '../inspection-links'

const START = '2026-10-05T01:00:00+00:00'
const NEXT = '2026-10-06T01:00:00.250000+00:00'
const at = (inspected_at: string | null, submitted_at = '2026-10-09T00:00:00+00:00') => ({ inspected_at, submitted_at })

describe('inspectionInDutyWindow', () => {
  it('a visit inside the window counts, even when filed long after the duty ended', () => {
    expect(inspectionInDutyWindow(at('2026-10-05T04:00:00+00:00'), START, NEXT)).toBe(true)
  })
  it('a visit before the Start is out, even when filed inside the window', () => {
    expect(inspectionInDutyWindow(at('2026-10-05T00:59:00+00:00', '2026-10-05T03:00:00+00:00'), START, NEXT)).toBe(false)
  })
  it('a visit exactly at the Start is in', () => {
    expect(inspectionInDutyWindow(at('2026-10-05T01:00:00+00:00'), START, NEXT)).toBe(true)
  })
  it('a visit exactly at the next Start is out (it belongs to the next duty)', () => {
    expect(inspectionInDutyWindow(at('2026-10-06T01:00:00.250000+00:00'), START, NEXT)).toBe(false)
    expect(inspectionInDutyWindow(at('2026-10-06T01:00:00.249999+00:00'), START, NEXT)).toBe(true)
  })
  it('no next Start: open-ended', () => {
    expect(inspectionInDutyWindow(at('2027-01-01T00:00:00+00:00'), START, null)).toBe(true)
    expect(inspectionInDutyWindow(at('2026-10-04T00:00:00+00:00'), START, null)).toBe(false)
  })
  it('a legacy row (no inspected_at) is placed by its filing time', () => {
    expect(inspectionInDutyWindow(at(null, '2026-10-05T05:00:00+00:00'), START, NEXT)).toBe(true)
    expect(inspectionInDutyWindow(at(null, '2026-10-07T05:00:00+00:00'), START, NEXT)).toBe(false)
    expect(inspectionInDutyWindow({ submitted_at: '2026-10-05T05:00:00+00:00' }, START, NEXT)).toBe(true)
  })
  it('mixed fractional digits compare as instants, not text', () => {
    // "…:00+00:00" vs "…:00.123+00:00": as strings '+' (0x2B) sorts before '.' (0x2E), so a text compare puts the start AFTER a
    // visit .123s later. As instants the visit is later and so inside.
    expect(inspectionInDutyWindow(at('2026-10-05T01:00:00.123+00:00'), '2026-10-05T01:00:00+00:00', null)).toBe(true)
    // and a dated visit (no fraction) at the same second as a fractional next Start is before it
    expect(inspectionInDutyWindow(at('2026-10-06T01:00:00+00:00'), START, '2026-10-06T01:00:00.123+00:00')).toBe(true)
    // …but a visit at :01 is after a next Start of :00.999
    expect(inspectionInDutyWindow(at('2026-10-06T01:00:01+00:00'), START, '2026-10-06T01:00:00.999+00:00')).toBe(false)
  })
})
