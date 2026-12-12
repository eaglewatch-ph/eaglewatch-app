import { describe, it, expect } from 'vitest'
import { summarizeReasons, NAME_HYGIENE_REASON_LABELS } from '../name-hygiene'

describe('summarizeReasons', () => {
  it('maps reason codes to human labels joined by a separator', () => {
    expect(summarizeReasons(['double_space', 'missing_guard_code']))
      .toBe('Double space · No guard code')
  })

  it('returns an empty string for no reasons', () => {
    expect(summarizeReasons([])).toBe('')
    expect(summarizeReasons(null)).toBe('')
    expect(summarizeReasons(undefined)).toBe('')
  })

  it('passes through an unknown code rather than dropping it', () => {
    expect(summarizeReasons(['double_space', 'mystery']))
      .toBe('Double space · mystery')
  })

  it('has a label for every documented reason code', () => {
    for (const code of [
      'bad_suffix', 'glued_initial', 'double_space', 'all_caps',
      'lowercase_start', 'missing_full_name', 'missing_guard_code',
    ]) {
      expect(NAME_HYGIENE_REASON_LABELS[code]).toBeTruthy()
    }
  })
})
