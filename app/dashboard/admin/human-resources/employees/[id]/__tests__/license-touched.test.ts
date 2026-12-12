import { describe, it, expect } from 'vitest'
import { licenseFieldAfterResult as next, licenseOriginalAfterResult as original } from '../license-touched'

const A = '2026-03-01'
const B = '2031-03-01'
const C = '2032-06-01'

describe('licenseFieldAfterResult', () => {
  it('a result with no baseline changes nothing (uncertain outcome, refusal)', () => {
    expect(next({ touched: true, value: A }, undefined)).toEqual({ touched: true, value: A, repaint: false })
    expect(next({ touched: false, value: A }, undefined)).toEqual({ touched: false, value: A, repaint: false })
  })

  it('touched resets when the input equals the new baseline', () => {
    expect(next({ touched: true, value: B }, B)).toEqual({ touched: false, value: B, repaint: false })
  })

  it('touched stays when the user retyped something else while the save was in flight, and is not overwritten', () => {
    expect(next({ touched: true, value: C }, B)).toEqual({ touched: true, value: C, repaint: false })
  })

  it('a NULL baseline matches an empty input only', () => {
    expect(next({ touched: true, value: '' }, null)).toEqual({ touched: false, value: '', repaint: false })
    expect(next({ touched: true, value: A }, null)).toEqual({ touched: true, value: A, repaint: false })
  })

  it('an untouched input is repainted with a different on-file value (licence moved elsewhere) and stays untouched', () => {
    expect(next({ touched: false, value: A }, B)).toEqual({ touched: false, value: B, repaint: true })
    expect(next({ touched: false, value: A }, null)).toEqual({ touched: false, value: '', repaint: true })
  })

  it('an untouched input that already shows the baseline is not repainted', () => {
    expect(next({ touched: false, value: A }, A)).toEqual({ touched: false, value: A, repaint: false })
  })
})

describe('licenseOriginalAfterResult (R1-B1)', () => {
  it('no baseline: the original and the notice flag are unchanged', () => {
    expect(original({ touched: true, value: C }, A, undefined, undefined)).toEqual({ original: A, typedKept: false })
  })

  it('a confirmed write (not changed-elsewhere) adopts the baseline, whatever is typed', () => {
    expect(original({ touched: true, value: C }, A, B, undefined)).toEqual({ original: B, typedKept: false })
    expect(original({ touched: false, value: A }, A, A, undefined)).toEqual({ original: A, typedKept: false })
  })

  it('changed-elsewhere with an untouched input adopts the external value', () => {
    expect(original({ touched: false, value: A }, A, B, true)).toEqual({ original: B, typedKept: false })
    expect(original({ touched: false, value: A }, A, null, true)).toEqual({ original: '', typedKept: false })
  })

  it('changed-elsewhere with a touched input that differs keeps the original FROZEN and flags the typed value', () => {
    expect(original({ touched: true, value: C }, A, B, true)).toEqual({ original: A, typedKept: true })
    expect(original({ touched: true, value: C }, A, null, true)).toEqual({ original: A, typedKept: true })
    expect(original({ touched: true, value: '' }, A, B, true)).toEqual({ original: A, typedKept: true })
  })

  it('changed-elsewhere with a touched input equal to the external value adopts it', () => {
    expect(original({ touched: true, value: B }, A, B, true)).toEqual({ original: B, typedKept: false })
    expect(original({ touched: true, value: '' }, A, null, true)).toEqual({ original: '', typedKept: false })
  })
})
