import { describe, it, expect } from 'vitest'
import { reconciledLabels } from '../ReconciledChip'

describe('reconciledLabels', () => {
  it('returns null for null/undefined timestamp', () => {
    expect(reconciledLabels(null)).toBeNull()
    expect(reconciledLabels(undefined)).toBeNull()
  })

  it('includes the reconciler name + a relative-time string', () => {
    const ts = '2026-06-21T20:00:00.000Z'
    const now = Math.floor(new Date('2026-06-24T20:00:00.000Z').getTime() / 1000) // exactly 3 days later
    const l = reconciledLabels(ts, 'Alex Cruz', { nowSec: now })
    expect(l?.by).toBe('Alex Cruz')
    expect(l?.relative).toBe('3d ago')
    expect(typeof l?.short).toBe('string')
    expect(typeof l?.full).toBe('string')
  })

  it('leaves by=null when no name is supplied', () => {
    const l = reconciledLabels('2026-06-21T20:00:00.000Z')
    expect(l?.by).toBeNull()
  })
})
