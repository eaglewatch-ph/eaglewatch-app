import { describe, it, expect } from 'vitest'
import { fixAppliedLabel, waitingFixLabel } from '@/lib/sa-payroll/corrections/waiting-links'

describe('queue pill labels', () => {
  it('waitingFixLabel: singular for one, counted for several', () => {
    expect(waitingFixLabel(1)).toBe('Fix requested')
    expect(waitingFixLabel(2)).toBe('2 fixes requested')
  })
  it('fixAppliedLabel: singular for one, counted for several', () => {
    expect(fixAppliedLabel(1)).toBe('Fix applied')
    expect(fixAppliedLabel(3)).toBe('3 fixes applied')
  })
})
