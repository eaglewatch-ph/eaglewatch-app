import { describe, it, expect } from 'vitest'
import {
  disciplineCaseHref,
  disciplineDetachmentHref,
  disciplineSourceHref,
  disciplineFiledByHref,
  biometricViolationHref,
} from '../deep-links'

const BASE = '/dashboard/admin/discipline-cases'

describe('disciplineCaseHref', () => {
  it('builds the correct href for a plain UUID', () => {
    const id = 'abc-123'
    expect(disciplineCaseHref(id)).toBe(`${BASE}?case=abc-123`)
  })

  it('applies encodeURIComponent to values that need encoding', () => {
    // A value with a space and an ampersand — both must be encoded
    const id = 'hello world&foo'
    expect(disciplineCaseHref(id)).toBe(`${BASE}?case=hello%20world%26foo`)
  })

  it('handles a typical UUID (no encoding needed)', () => {
    const uuid = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    expect(disciplineCaseHref(uuid)).toBe(`${BASE}?case=${uuid}`)
  })
})

describe('disciplineDetachmentHref', () => {
  it('builds the correct href for a plain detachment id', () => {
    const id = 'det-456'
    expect(disciplineDetachmentHref(id)).toBe(`${BASE}?det=det-456`)
  })

  it('applies encodeURIComponent to a value needing encoding', () => {
    const id = 'id with spaces'
    expect(disciplineDetachmentHref(id)).toBe(`${BASE}?det=id%20with%20spaces`)
  })

  it('handles a typical UUID', () => {
    const uuid = '3d490a70-94ce-11e2-9e96-0800200c9a66'
    expect(disciplineDetachmentHref(uuid)).toBe(`${BASE}?det=${uuid}`)
  })
})

describe('disciplineSourceHref', () => {
  it('builds the correct href for a plain source string', () => {
    expect(disciplineSourceHref('biometric')).toBe(
      `${BASE}?tab=deviation&source=biometric`,
    )
  })

  it('applies encodeURIComponent to a source value needing encoding', () => {
    // A hypothetical source with a space (verifies encoding is applied)
    expect(disciplineSourceHref('manual entry')).toBe(
      `${BASE}?tab=deviation&source=manual%20entry`,
    )
  })

  it('handles each known source value unchanged', () => {
    const sources = ['biometric', 'single_post', 'arrival', 'deviation_queue', 'manual']
    for (const src of sources) {
      expect(disciplineSourceHref(src)).toBe(
        `${BASE}?tab=deviation&source=${src}`,
      )
    }
  })
})

describe('disciplineFiledByHref', () => {
  it('builds the correct href for a plain UUID', () => {
    const id = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    expect(disciplineFiledByHref(id)).toBe(`${BASE}?sup=${id}`)
  })

  it('applies encodeURIComponent to values that need encoding', () => {
    // A value with a space and an ampersand — both must be encoded
    const id = 'hello world&foo'
    expect(disciplineFiledByHref(id)).toBe(`${BASE}?sup=hello%20world%26foo`)
  })

  it('handles a typical UUID (no encoding needed)', () => {
    const uuid = '3d490a70-94ce-11e2-9e96-0800200c9a66'
    expect(disciplineFiledByHref(uuid)).toBe(`${BASE}?sup=${uuid}`)
  })
})

const BIO_BASE = '/dashboard/admin/manhour/biometrics'

describe('biometricViolationHref', () => {
  it('builds a batch-scoped href with encoded violation id', () => {
    const batchId = 'f47ac10b-58cc-4372-a567-0e02b2c3d479'
    const violationId = '3d490a70-94ce-11e2-9e96-0800200c9a66'
    const href = biometricViolationHref(batchId, violationId)
    expect(href).toContain(batchId)
    expect(href).toContain(`violation=${encodeURIComponent(violationId)}`)
    expect(href).toBe(`${BIO_BASE}/${batchId}?violation=${violationId}`)
  })

  it('applies encodeURIComponent to a violation id that needs encoding', () => {
    const batchId = 'batch-abc'
    const violationId = 'id with spaces&special'
    const href = biometricViolationHref(batchId, violationId)
    expect(href).toContain(batchId)
    expect(href).toContain('id%20with%20spaces%26special')
  })

  it('falls back to the biometrics index when batchId is null', () => {
    expect(biometricViolationHref(null, 'any-violation-id')).toBe(BIO_BASE)
  })

  it('falls back to the biometrics index when batchId is an empty string', () => {
    expect(biometricViolationHref('', 'any-violation-id')).toBe(BIO_BASE)
  })
})
