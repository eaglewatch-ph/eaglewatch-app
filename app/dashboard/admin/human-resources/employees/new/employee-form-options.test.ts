import { describe, it, expect } from 'vitest'
import {
  preservedOption,
  RELIGION_OPTIONS,
  CIVIL_STATUS_OPTIONS,
  EMPLOYMENT_TYPE_OPTIONS,
  POSITION_OPTIONS,
} from './employee-form-options'

const RELIGION_VALUES = RELIGION_OPTIONS as readonly string[]
const CIVIL_VALUES = CIVIL_STATUS_OPTIONS.map((o) => o.value)
const EMPLOYMENT_VALUES = EMPLOYMENT_TYPE_OPTIONS.map((o) => o.value)

describe('preservedOption', () => {
  it('returns the stored value when it is not a canonical option (real legacy religions)', () => {
    // These are real values in production that are NOT in the option list and
    // were silently dropped on edit, failing the hidden-tab required check.
    expect(preservedOption('Other', RELIGION_VALUES)).toBe('Other')
    expect(preservedOption('Muslim', RELIGION_VALUES)).toBe('Muslim')
    expect(preservedOption('Evangelical Christian', RELIGION_VALUES)).toBe('Evangelical Christian')
    expect(preservedOption('Aglipayan', RELIGION_VALUES)).toBe('Aglipayan')
  })

  it('returns null when the value already matches a canonical option', () => {
    expect(preservedOption('Roman Catholic', RELIGION_VALUES)).toBeNull()
    expect(preservedOption('Islam', RELIGION_VALUES)).toBeNull()
    expect(preservedOption('single', CIVIL_VALUES)).toBeNull()
    expect(preservedOption('married', CIVIL_VALUES)).toBeNull()
    expect(preservedOption('field_employee', EMPLOYMENT_VALUES)).toBeNull()
  })

  it('returns null for empty / null / undefined (handled by the required check, not preservation)', () => {
    expect(preservedOption(null, RELIGION_VALUES)).toBeNull()
    expect(preservedOption(undefined, RELIGION_VALUES)).toBeNull()
    expect(preservedOption('', RELIGION_VALUES)).toBeNull()
  })

  it('matches case-sensitively so the exact stored string is preserved, not normalized', () => {
    // 'Single' (capitalized) is NOT option value 'single' — inject it verbatim
    // so the select shows it and re-saves it unchanged rather than blanking it.
    expect(preservedOption('Single', CIVIL_VALUES)).toBe('Single')
    expect(preservedOption('OTHERS', RELIGION_VALUES)).toBe('OTHERS')
  })

  it('preserves a non-canonical legacy position (mirrors the existing position guard)', () => {
    expect(preservedOption('Roving Guard', POSITION_OPTIONS as readonly string[])).toBe('Roving Guard')
    expect(preservedOption('Security Guard', POSITION_OPTIONS as readonly string[])).toBeNull()
  })
})
