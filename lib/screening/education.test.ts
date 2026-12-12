import { describe, it, expect } from 'vitest'
import { EDUCATION_LEVELS, educationRank } from './education'

describe('EDUCATION_LEVELS', () => {
  it('lists the 7 attainment values in ascending order', () => {
    expect(EDUCATION_LEVELS).toEqual([
      'Highschool Graduate','1st yr college','2nd yr college','3rd yr college',
      '4th yr college','College Graduate','Post Graduate',
    ])
  })
})
describe('educationRank', () => {
  it('returns the index for a known value', () => {
    expect(educationRank('Highschool Graduate')).toBe(0)
    expect(educationRank('College Graduate')).toBe(5)
    expect(educationRank('Post Graduate')).toBe(6)
  })
  it('returns null for unknown / null values', () => {
    expect(educationRank(null)).toBeNull()
    expect(educationRank('')).toBeNull()
    expect(educationRank('College Level')).toBeNull()
  })
})
