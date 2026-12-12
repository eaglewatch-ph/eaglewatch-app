// lib/showcase/__tests__/audit-diff.test.ts
import { describe, it, expect } from 'vitest'
import { computeAuditDiff } from '../audit-diff'

describe('computeAuditDiff', () => {
  const payload = { clientNames: ['Acme', 'Beta'], cities: ['Makati', 'Quezon City'] }
  it('flags every entry as new when there is no prior snapshot', () => {
    const d = computeAuditDiff(null, payload)
    expect(d.hasPrev).toBe(false)
    expect(d.addedClients).toEqual(['Acme', 'Beta'])
    expect(d.addedCities).toEqual(['Makati', 'Quezon City'])
    expect(d.removedClients).toEqual([])
  })
  it('computes added + removed against a prior snapshot', () => {
    const prev = { at: '2026-06-01', by: 'x', clientNames: ['Acme', 'Gamma'], cities: ['Makati'] }
    const d = computeAuditDiff(prev, payload)
    expect(d.hasPrev).toBe(true)
    expect(d.addedClients).toEqual(['Beta'])
    expect(d.removedClients).toEqual(['Gamma'])
    expect(d.addedCities).toEqual(['Quezon City'])
    expect(d.removedCities).toEqual([])
  })
  it('reports no changes when identical', () => {
    const prev = { at: '2026-06-01', by: 'x', clientNames: ['Beta', 'Acme'], cities: ['Quezon City', 'Makati'] }
    const d = computeAuditDiff(prev, payload)
    expect(d.changed).toBe(false)
  })
})
