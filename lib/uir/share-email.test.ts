import { describe, it, expect } from 'vitest'
import { isValidShareEmail, buildShareEmailHtml } from './share-email'

describe('isValidShareEmail', () => {
  it('accepts a normal address', () => expect(isValidShareEmail('client@example.com')).toBe(true))
  it('trims surrounding whitespace', () => expect(isValidShareEmail('  a@b.co  ')).toBe(true))
  it('rejects missing @ / domain / blank', () => {
    expect(isValidShareEmail('nope')).toBe(false)
    expect(isValidShareEmail('a@')).toBe(false)
    expect(isValidShareEmail('a@b')).toBe(false)
    expect(isValidShareEmail('')).toBe(false)
  })
})

describe('buildShareEmailHtml', () => {
  const out = buildShareEmailHtml({
    uirRef: 'UIR-20260622-0013',
    url: 'https://ewiapp.eaglewatch.ph/uir/share/abc123',
    expiresAt: '2026-06-29T10:00:00.000Z',
  })
  it('subject names the incident ref', () => expect(out.subject).toContain('UIR-20260622-0013'))
  it('body links to the share url', () => expect(out.html).toContain('https://ewiapp.eaglewatch.ph/uir/share/abc123'))
  it('body states the PHT expiry date', () => expect(out.html).toMatch(/Jun(?:ne)? 29, 2026/))
  it('falls back gracefully when ref is null', () => {
    const o = buildShareEmailHtml({ uirRef: null, url: 'https://x/uir/share/t', expiresAt: '2026-06-29T10:00:00.000Z' })
    expect(o.subject).toContain('incident report')
    expect(o.html).toContain('https://x/uir/share/t')
  })
})
