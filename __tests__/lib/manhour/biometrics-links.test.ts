// __tests__/lib/manhour/biometrics-links.test.ts
import { describe, it, expect } from 'vitest'
import { biometricsForDetachmentHref, isDetachmentId } from '@/lib/manhour/biometrics-links'

const DET = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'

describe('biometricsForDetachmentHref', () => {
  it('links a detachment id to the filtered Biometrics Audit list', () => {
    expect(biometricsForDetachmentHref(DET)).toBe(`/dashboard/admin/manhour/biometrics?det=${DET}`)
  })

  it('returns null for keys that are not detachment ids', () => {
    // Unresolved trend group keys and the combined-series key must not link.
    for (const k of ['__all__', 'unknown', '', 'late_in']) {
      expect(biometricsForDetachmentHref(k)).toBeNull()
    }
  })
})

describe('isDetachmentId', () => {
  it('accepts a uuid and rejects anything else, including undefined', () => {
    expect(isDetachmentId(DET)).toBe(true)
    expect(isDetachmentId(undefined)).toBe(false)
    expect(isDetachmentId(null)).toBe(false)
    expect(isDetachmentId(`${DET}' or 1=1`)).toBe(false)
  })
})
