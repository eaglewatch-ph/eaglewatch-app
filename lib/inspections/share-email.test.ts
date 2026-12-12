import { describe, it, expect } from 'vitest'
import { buildInspectionShareEmailHtml, isValidShareEmail } from './share-email'

describe('buildInspectionShareEmailHtml', () => {
  it('uses the inspection ref in the subject when present', () => {
    const { subject, html } = buildInspectionShareEmailHtml({
      inspectionRef: 'INS-20260624-0001', url: 'https://x/ins/share/abc', expiresAt: '2026-06-30T00:00:00Z',
    })
    expect(subject).toContain('INS-20260624-0001')
    expect(html).toContain('https://x/ins/share/abc')
    expect(html).toMatch(/expires on/i)
  })
  it('falls back to a generic subject when ref is null', () => {
    expect(buildInspectionShareEmailHtml({ inspectionRef: null, url: 'u', expiresAt: '2026-06-30T00:00:00Z' }).subject)
      .toBe('Eagle Watch — Inspection Report')
  })
  it('formats the expiry date in PHT (Asia/Manila)', () => {
    const { html } = buildInspectionShareEmailHtml({
      inspectionRef: null, url: 'u', expiresAt: '2026-06-30T00:00:00Z',
    })
    // 2026-06-30T00:00:00Z = Jun 30, 2026 in PHT (UTC+8)
    expect(html).toMatch(/Jun 30, 2026/)
  })
})

describe('isValidShareEmail (re-exported)', () => {
  it('accepts a normal address and rejects junk', () => {
    expect(isValidShareEmail('client@acme.com')).toBe(true)
    expect(isValidShareEmail('nope')).toBe(false)
  })
})
