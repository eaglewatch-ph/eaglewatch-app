import { describe, it, expect } from 'vitest'
import { partitionAccountingEmails } from '@/lib/idof/accounting-settings'

describe('partitionAccountingEmails', () => {
  it('splits a comma/newline list into all-valid + normalized', () => {
    const result = partitionAccountingEmails('accounting1@eaglewatch.ph, accounting2@eaglewatch.ph\naccounting3@eaglewatch.ph')
    expect(result.valid).toEqual(['accounting1@eaglewatch.ph', 'accounting2@eaglewatch.ph', 'accounting3@eaglewatch.ph'])
    expect(result.invalid).toEqual([])
    expect(result.normalized).toBe('accounting1@eaglewatch.ph, accounting2@eaglewatch.ph, accounting3@eaglewatch.ph')
  })

  it('flags a bad entry as invalid and excludes it from normalized', () => {
    const result = partitionAccountingEmails('accounting1@eaglewatch.ph, notanemail')
    expect(result.valid).toEqual(['accounting1@eaglewatch.ph'])
    expect(result.invalid).toEqual(['notanemail'])
    expect(result.normalized).toBe('accounting1@eaglewatch.ph')
  })

  it('collapses case-insensitive duplicates, preserving first-seen casing', () => {
    const result = partitionAccountingEmails('Accounting1@eaglewatch.ph, accounting1@EagleWatch.ph, accounting1@eaglewatch.ph')
    expect(result.valid).toEqual(['Accounting1@eaglewatch.ph'])
    expect(result.normalized).toBe('Accounting1@eaglewatch.ph')
  })

  it('returns all-empty for an empty string', () => {
    const result = partitionAccountingEmails('')
    expect(result.valid).toEqual([])
    expect(result.invalid).toEqual([])
    expect(result.normalized).toBe('')
  })
})
