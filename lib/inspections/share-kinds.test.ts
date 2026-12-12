import { describe, it, expect } from 'vitest'
import { INSPECTION_KINDS, isInspectionKind } from './share-kinds'

describe('INSPECTION_KINDS', () => {
  it('sp maps to sa_inspections_sp with shape sp', () => {
    expect(INSPECTION_KINDS.sp.table).toBe('sa_inspections_sp')
    expect(INSPECTION_KINDS.sp.shape).toBe('sp')
  })
  it('ps_sp maps to sa_inspections_planet_sports_sp with shape sp', () => {
    expect(INSPECTION_KINDS.ps_sp.table).toBe('sa_inspections_planet_sports_sp')
    expect(INSPECTION_KINDS.ps_sp.shape).toBe('sp')
  })
  it('det maps to sa_inspections_det with shape det', () => {
    expect(INSPECTION_KINDS.det.table).toBe('sa_inspections_det')
    expect(INSPECTION_KINDS.det.shape).toBe('det')
  })
  it('ps_det maps to sa_inspections_planet_sports_det with shape det', () => {
    expect(INSPECTION_KINDS.ps_det.table).toBe('sa_inspections_planet_sports_det')
    expect(INSPECTION_KINDS.ps_det.shape).toBe('det')
  })
  it('all 4 kinds have a clientLabel', () => {
    for (const kind of ['sp', 'ps_sp', 'det', 'ps_det'] as const) {
      expect(INSPECTION_KINDS[kind].clientLabel).toBeTruthy()
    }
  })
})

describe('isInspectionKind', () => {
  it('accepts all 4 valid kinds', () => {
    expect(isInspectionKind('sp')).toBe(true)
    expect(isInspectionKind('ps_sp')).toBe(true)
    expect(isInspectionKind('det')).toBe(true)
    expect(isInspectionKind('ps_det')).toBe(true)
  })
  it('rejects invalid strings', () => {
    expect(isInspectionKind('x')).toBe(false)
    expect(isInspectionKind('')).toBe(false)
    expect(isInspectionKind('SP')).toBe(false)
  })
})
