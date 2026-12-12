import { describe, it, expect } from 'vitest'
import { hintDiffers, hintLabel, hintPatch, type DarSoundoffHint } from '@/lib/dar/soundoff-hint'

// 08:02 and 20:05 PHT on 2026-10-08.
const IN = '2026-10-08T08:02:00+08:00'
const OUT = '2026-10-08T20:05:00+08:00'
const complete: DarSoundoffHint = { startAt: IN, endAt: OUT, hours: 12, isDayOff: false }
const startOnly: DarSoundoffHint = { startAt: IN, endAt: null, hours: null, isDayOff: false }
const dayOff: DarSoundoffHint = { startAt: null, endAt: null, hours: null, isDayOff: true }
const card = (over: Partial<{ statusCode: string; timeIn: string | null; timeOut: string | null }> = {}) =>
  ({ statusCode: 'present', timeIn: null, timeOut: null, ...over })

describe('hintDiffers', () => {
  it('day-off hint vs present → true; vs day_off → false', () => {
    expect(hintDiffers(dayOff, card({ statusCode: 'present' }))).toBe(true)
    expect(hintDiffers(dayOff, card({ statusCode: 'day_off' }))).toBe(false)
  })
  it('complete hint vs blank times → true', () => {
    expect(hintDiffers(complete, card())).toBe(true)
  })
  it('complete hint vs the same times → false (also when spelled in another zone)', () => {
    expect(hintDiffers(complete, card({ timeIn: IN, timeOut: OUT }))).toBe(false)
    expect(hintDiffers(complete, card({ timeIn: '2026-10-08T00:02:00Z', timeOut: '2026-10-08T12:05:00+00:00' }))).toBe(false)
  })
  it('complete hint vs 1 minute apart → true', () => {
    expect(hintDiffers(complete, card({ timeIn: '2026-10-08T08:03:00+08:00', timeOut: OUT }))).toBe(true)
    expect(hintDiffers(complete, card({ timeIn: IN, timeOut: '2026-10-08T20:04:00+08:00' }))).toBe(true)
  })
  it('start-only hint vs the same timeIn and a blank timeOut → false', () => {
    expect(hintDiffers(startOnly, card({ timeIn: IN, timeOut: null }))).toBe(false)
  })
  it('present hint vs a VL card → true (even when the times match)', () => {
    expect(hintDiffers(complete, card({ statusCode: 'VL' }))).toBe(true)
    expect(hintDiffers(complete, card({ statusCode: 'VL', timeIn: IN, timeOut: OUT }))).toBe(true)
  })
  it('AUGMENT with matching times → false', () => {
    expect(hintDiffers(complete, card({ statusCode: 'AUGMENT', timeIn: IN, timeOut: OUT }))).toBe(false)
  })
  it('a hint with nothing to offer never differs', () => {
    expect(hintDiffers({ startAt: null, endAt: null, hours: null, isDayOff: false }, card())).toBe(false)
  })
})

describe('hintPatch', () => {
  it('day off → day_off with the status picker open and blank times', () => {
    expect(hintPatch(dayOff, card({ timeIn: IN, timeOut: OUT }))).toEqual({
      statusCode: 'day_off', statusOverride: true, timeIn: null, timeOut: null, timePrefilled: false,
    })
  })
  it('complete hint on VL → present, picker closed, hint times', () => {
    expect(hintPatch(complete, card({ statusCode: 'VL' }))).toEqual({
      statusCode: 'present', statusOverride: false, timeIn: IN, timeOut: OUT, timePrefilled: false,
    })
  })
  it('start-only keeps the card timeOut', () => {
    const p = hintPatch(startOnly, card({ timeOut: OUT }))
    expect(p.timeIn).toBe(IN)
    expect(p.timeOut).toBe(OUT)
  })
  it('AUGMENT stays AUGMENT', () => {
    const p = hintPatch(complete, card({ statusCode: 'AUGMENT' }))
    expect(p.statusCode).toBe('AUGMENT')
    expect(p.statusOverride).toBe(true)
  })
})

describe('hintLabel', () => {
  it('formats PHT 24h clock times', () => {
    expect(hintLabel(complete)).toBe('08:02–20:05')
    expect(hintLabel(startOnly)).toBe('in 08:02')
    expect(hintLabel({ ...startOnly, startAt: null, endAt: OUT })).toBe('out 20:05')
    expect(hintLabel(dayOff)).toBe('Day off')
  })
  it('renders PHT, not the runtime zone', () => {
    // 00:02Z is 08:02 PHT.
    expect(hintLabel({ ...complete, startAt: '2026-10-08T00:02:00Z', endAt: '2026-10-08T12:05:00Z' })).toBe('08:02–20:05')
  })
})
