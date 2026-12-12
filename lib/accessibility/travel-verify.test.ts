import { describe, it, expect } from 'vitest'
import {
  addressFingerprint, isOverrideCurrent, resolveTravelGrade, classifyVerification,
  PRECISE_PRECISIONS,
} from './travel-verify'

const DET = '11111111-1111-1111-1111-111111111111'
const OTHER_DET = '22222222-2222-2222-2222-222222222222'

describe('addressFingerprint', () => {
  it('is stable across whitespace and casing', () => {
    const a = addressFingerprint(DET, '12 Mabini St', 'Poblacion', 'Cebu City')
    const b = addressFingerprint(DET, '  12 mabini st ', 'POBLACION', 'cebu city')
    expect(a).toBe(b)
  })

  it('changes when the detachment changes', () => {
    const a = addressFingerprint(DET, '12 Mabini St', 'Poblacion', 'Cebu City')
    const b = addressFingerprint(OTHER_DET, '12 Mabini St', 'Poblacion', 'Cebu City')
    expect(a).not.toBe(b)
  })

  it('changes when any address part changes', () => {
    const base = addressFingerprint(DET, '12 Mabini St', 'Poblacion', 'Cebu City')
    expect(addressFingerprint(DET, '13 Mabini St', 'Poblacion', 'Cebu City')).not.toBe(base)
    expect(addressFingerprint(DET, '12 Mabini St', 'Lahug', 'Cebu City')).not.toBe(base)
    expect(addressFingerprint(DET, '12 Mabini St', 'Poblacion', 'Mandaue')).not.toBe(base)
  })

  it('tolerates nulls', () => {
    expect(addressFingerprint(null, null, null, null)).toBeTypeOf('string')
  })
})

describe('isOverrideCurrent', () => {
  const fp = addressFingerprint(DET, 'St', 'Brgy', 'City')

  it('is false with no override on file', () => {
    expect(isOverrideCurrent(null, null, fp)).toBe(false)
  })

  it('is true when the stored fingerprint still matches', () => {
    expect(isOverrideCurrent('B', fp, fp)).toBe(true)
  })

  it('is false when the guard moved detachment (stale fingerprint)', () => {
    const stale = addressFingerprint(OTHER_DET, 'St', 'Brgy', 'City')
    expect(isOverrideCurrent('B', stale, fp)).toBe(false)
  })

  it('is false when the stored fingerprint is missing', () => {
    expect(isOverrideCurrent('B', null, fp)).toBe(false)
  })
})

describe('resolveTravelGrade — admin > claimed > computed', () => {
  it('prefers a current admin override', () => {
    expect(resolveTravelGrade({ adminGrade: 'B', overrideCurrent: true, claimedMinutes: 200, computedMinutes: 200 }))
      .toEqual({ grade: 'B', source: 'admin', minutes: null })
  })

  it('ignores a stale admin override and falls through to claimed', () => {
    expect(resolveTravelGrade({ adminGrade: 'B', overrideCurrent: false, claimedMinutes: 45, computedMinutes: 200 }))
      .toEqual({ grade: 'B', source: 'claimed', minutes: 45 })
  })

  it('falls back to computed when there is no claim', () => {
    expect(resolveTravelGrade({ adminGrade: null, overrideCurrent: false, claimedMinutes: null, computedMinutes: 80 }))
      .toEqual({ grade: 'C', source: 'computed', minutes: 80 })
  })

  it('is ungraded when nothing is available', () => {
    expect(resolveTravelGrade({ adminGrade: null, overrideCurrent: false, claimedMinutes: null, computedMinutes: null }))
      .toEqual({ grade: null, source: 'none', minutes: null })
  })
})

describe('classifyVerification', () => {
  const base = { adminGrade: null, overrideCurrent: false, homePrecision: 'rooftop' as string | null }

  it('admin_verified wins over everything', () => {
    const r = classifyVerification({ ...base, adminGrade: 'B', overrideCurrent: true, claimedMinutes: 20, computedMinutes: 300 })
    expect(r.state).toBe('admin_verified')
  })

  it('computed_only when there is no claim', () => {
    const r = classifyVerification({ ...base, claimedMinutes: null, computedMinutes: 100 })
    expect(r.state).toBe('computed_only')
  })

  it('consistent when claimed and computed are within one band', () => {
    // 45 min -> B, 70 min -> C : one band apart
    const r = classifyVerification({ ...base, claimedMinutes: 45, computedMinutes: 70 })
    expect(r.state).toBe('consistent')
  })

  it('consistent when the two land in the same band', () => {
    const r = classifyVerification({ ...base, claimedMinutes: 40, computedMinutes: 55 })
    expect(r.state).toBe('consistent')
  })

  it('flagged when >= 2 bands apart on a rooftop geocode', () => {
    // 30 min -> A, 150 min -> E : four bands apart
    const r = classifyVerification({ ...base, claimedMinutes: 30, computedMinutes: 150 })
    expect(r.state).toBe('flagged')
    expect(r.detail).toBe('claims 30m, est. 2h 30m')
  })

  it('flags in the other direction too', () => {
    const r = classifyVerification({ ...base, claimedMinutes: 300, computedMinutes: 20 })
    expect(r.state).toBe('flagged')
    expect(r.detail).toBe('claims 5h, est. 20m')
  })

  it('accepts a range geocode for flagging', () => {
    const r = classifyVerification({ ...base, homePrecision: 'range', claimedMinutes: 30, computedMinutes: 150 })
    expect(r.state).toBe('flagged')
  })

  it('NEVER flags on an approximate (city-centroid) geocode', () => {
    const r = classifyVerification({ ...base, homePrecision: 'approximate', claimedMinutes: 30, computedMinutes: 150 })
    expect(r.state).toBe('unverifiable')
  })

  it('NEVER flags on a failed or missing geocode', () => {
    expect(classifyVerification({ ...base, homePrecision: 'failed', claimedMinutes: 30, computedMinutes: 150 }).state)
      .toBe('unverifiable')
    expect(classifyVerification({ ...base, homePrecision: null, claimedMinutes: 30, computedMinutes: null }).state)
      .toBe('unverifiable')
  })

  it('is unverifiable when the claim exists but nothing was computed', () => {
    const r = classifyVerification({ ...base, claimedMinutes: 45, computedMinutes: null })
    expect(r.state).toBe('unverifiable')
  })

  it('is unverifiable when there is neither a claim nor a computation', () => {
    const r = classifyVerification({ ...base, claimedMinutes: null, computedMinutes: null })
    expect(r.state).toBe('unverifiable')
  })

  it('only rooftop and range count as precise', () => {
    expect([...PRECISE_PRECISIONS].sort()).toEqual(['range', 'rooftop'])
  })
})
