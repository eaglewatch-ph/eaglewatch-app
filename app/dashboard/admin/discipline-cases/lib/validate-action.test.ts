import { describe, it, expect } from 'vitest'
import { validateActionInput, ACTION_VALUES } from './validate-action'

describe('validateActionInput', () => {
  it('rejects an empty action', () => {
    expect(validateActionInput({ actionTaken: '', suspensionDays: null })).toEqual({ ok: false, error: 'Choose an action.' })
  })
  it('rejects an action not in the allowed enum', () => {
    expect(validateActionInput({ actionTaken: 'fired', suspensionDays: null }).ok).toBe(false)
  })
  it('accepts a warning with no suspension days', () => {
    expect(validateActionInput({ actionTaken: 'warning', suspensionDays: null })).toEqual({ ok: true })
  })
  it('requires positive days for a suspension', () => {
    expect(validateActionInput({ actionTaken: 'suspension', suspensionDays: 0 }).ok).toBe(false)
    expect(validateActionInput({ actionTaken: 'suspension', suspensionDays: 3 })).toEqual({ ok: true })
  })
  it('exposes the 5 allowed enum values', () => {
    expect(ACTION_VALUES).toEqual(['warning', 'suspension', 'defer_suspension', 'stagger_suspension', 'dismissal'])
  })
})
