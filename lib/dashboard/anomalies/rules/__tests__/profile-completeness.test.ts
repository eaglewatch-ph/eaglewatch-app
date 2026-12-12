import { describe, it, expect } from 'vitest'
import { summarizeMissing, PROFILE_FIELD_LABELS } from '../profile-completeness'

describe('summarizeMissing', () => {
  it('maps field codes to labels joined by a separator', () => {
    expect(summarizeMissing(['gender', 'contact'])).toBe('Gender · Contact number')
  })

  it('returns an empty string for no missing fields', () => {
    expect(summarizeMissing([])).toBe('')
    expect(summarizeMissing(null)).toBe('')
    expect(summarizeMissing(undefined)).toBe('')
  })

  it('passes through an unknown code rather than dropping it', () => {
    expect(summarizeMissing(['gender', 'mystery'])).toBe('Gender · mystery')
  })

  it('has a label for every documented field code', () => {
    for (const code of ['gender', 'contact', 'birth_date', 'hire_date']) {
      expect(PROFILE_FIELD_LABELS[code]).toBeTruthy()
    }
  })

  it('labels the hire-date gap in plain language, not the column name', () => {
    expect(summarizeMissing(['hire_date'])).toBe('Hire date')
    expect(summarizeMissing(['birth_date', 'hire_date'])).toBe('Birth date · Hire date')
  })
})
