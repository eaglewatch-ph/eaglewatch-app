import { describe, it, expect } from 'vitest'
import { parseScreeningForm, screeningPatchIsEmpty } from './form'
function fd(entries: Record<string, string>): FormData {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}
describe('parseScreeningForm', () => {
  it('parses ages and education, converting ft/in to cm', () => {
    const p = parseScreeningForm(fd({
      screen_min_age: '21', screen_max_age: '45',
      screen_min_height_ft: '5', screen_min_height_in: '4', screen_min_education: 'College Graduate',
    }))
    expect(p.min_age).toBe(21)
    expect(p.max_age).toBe(45)
    expect(p.min_height_cm).toBeCloseTo(162.56, 2)
    expect(p.min_education).toBe('College Graduate')
  })
  it('maps blanks to null', () => {
    const p = parseScreeningForm(fd({
      screen_min_age: '', screen_max_age: '', screen_min_height_ft: '', screen_min_height_in: '', screen_min_education: '',
    }))
    expect(p).toEqual({ min_age: null, max_age: null, min_height_cm: null, min_education: null })
  })
  it('height with feet but blank inches still converts (inches=0)', () => {
    const p = parseScreeningForm(fd({ screen_min_height_ft: '6', screen_min_height_in: '' }))
    expect(p.min_height_cm).toBeCloseTo(182.88, 2)
  })
  it('ignores an unknown education value (null)', () => {
    const p = parseScreeningForm(fd({ screen_min_education: 'Bogus Level' }))
    expect(p.min_education).toBeNull()
  })
  it('ignores a negative feet value (null height)', () => {
    expect(parseScreeningForm(fd({ screen_min_height_ft: '-1' })).min_height_cm).toBeNull()
  })
  it('drops out-of-range ages to null', () => {
    expect(parseScreeningForm(fd({ screen_min_age: '-5', screen_max_age: '150' })))
      .toMatchObject({ min_age: null, max_age: null })
  })
  it('drops a zero/negative height to null', () => {
    expect(parseScreeningForm(fd({ screen_min_height_ft: '0', screen_min_height_in: '0' })).min_height_cm).toBeNull()
  })
})
describe('screeningPatchIsEmpty', () => {
  it('is true when every field is null', () => {
    expect(screeningPatchIsEmpty({ min_age: null, max_age: null, min_height_cm: null, min_education: null })).toBe(true)
  })
  it('is false when any field is set', () => {
    expect(screeningPatchIsEmpty({ min_age: 21, max_age: null, min_height_cm: null, min_education: null })).toBe(false)
  })
})
