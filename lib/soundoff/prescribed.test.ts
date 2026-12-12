import { describe, it, expect } from 'vitest'
import { prescribedForPick, classifyDivergence } from './prescribed'

describe('prescribedForPick', () => {
  const det = { prescribed_ds: 12, prescribed_ns: 10 }

  it('reads the shift the guard picked, not the other one', () => {
    expect(prescribedForPick(det, 'DS')).toBe(12)
    expect(prescribedForPick(det, 'NS')).toBe(10)
  })

  it('returns null when the store has no baseline for that shift', () => {
    expect(prescribedForPick({ prescribed_ds: null, prescribed_ns: 10 }, 'DS')).toBeNull()
    expect(prescribedForPick({}, 'NS')).toBeNull()
  })

  it('returns null when nothing is picked yet', () => {
    expect(prescribedForPick(undefined, 'DS')).toBeNull()
    expect(prescribedForPick(det, '')).toBeNull()
  })
})

describe('classifyDivergence', () => {
  it('classifies over and under', () => {
    expect(classifyDivergence(13, 12)).toBe('extension')
    expect(classifyDivergence(11, 12)).toBe('undertime')
  })

  it('treats an exact match as no divergence', () => {
    expect(classifyDivergence(12, 12)).toBe('none')
  })

  // An unknown baseline must ABSTAIN, never fall back to a fabricated number.
  // A hard `?? 12` at the 28 stores with no IDOF is how an admin ends up
  // approving overtime against a figure nobody signed.
  it('abstains when the baseline is unknown', () => {
    expect(classifyDivergence(13, null)).toBe('none')
  })

  it('abstains on unusable hours', () => {
    expect(classifyDivergence(null, 12)).toBe('none')
    expect(classifyDivergence(NaN, 12)).toBe('none')
    expect(classifyDivergence(0, 12)).toBe('none')
    expect(classifyDivergence(-3, 12)).toBe('none')
  })
})
