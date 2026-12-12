// lib/dashboard/anomalies/__tests__/overdue-out-guards.test.ts
import { describe, it, expect } from 'vitest'
import { overdueSeverity } from '../rules/overdue-out-guards'

describe('overdue out-guards severity', () => {
  it('is ok when none are overdue', () => {
    expect(overdueSeverity(0)).toBe('ok')
  })
  it('warns when at least one is overdue', () => {
    expect(overdueSeverity(1)).toBe('warn')
    expect(overdueSeverity(6)).toBe('warn')
  })
})
