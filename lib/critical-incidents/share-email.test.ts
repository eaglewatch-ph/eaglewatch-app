import { describe, it, expect } from 'vitest'
import { buildCiShareEmailHtml, isValidShareEmail } from './share-email'

describe('buildCiShareEmailHtml', () => {
  it('uses the incident ref in the subject when present', () => {
    const { subject, html } = buildCiShareEmailHtml({
      incidentRef: 'CI-20260623-0001', url: 'https://x/ci/share/abc', expiresAt: '2026-06-30T00:00:00Z',
    })
    expect(subject).toContain('CI-20260623-0001')
    expect(html).toContain('https://x/ci/share/abc')
    expect(html).toMatch(/expires on/i)
  })
  it('falls back to a generic subject when ref is null', () => {
    expect(buildCiShareEmailHtml({ incidentRef: null, url: 'u', expiresAt: '2026-06-30T00:00:00Z' }).subject)
      .toBe('Eagle Watch — critical incident report')
  })
})

describe('isValidShareEmail (re-exported)', () => {
  it('accepts a normal address and rejects junk', () => {
    expect(isValidShareEmail('client@acme.com')).toBe(true)
    expect(isValidShareEmail('nope')).toBe(false)
  })
})
