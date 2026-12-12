// lib/clients/logo.test.ts
import { describe, expect, it } from 'vitest'
import {
  clientInitials, clientHue, clientColor,
  logoExtFor, logoObjectPath, logoPathFromPublicUrl,
  LOGO_MAX_BYTES,
} from './logo'

describe('clientInitials', () => {
  it('uses the first letter of the first two words', () => {
    expect(clientInitials('Planet Sports')).toBe('PS')
    expect(clientInitials('Mercury Drug Corporation')).toBe('MD')
  })
  it('uses the first two letters of a single-word name', () => {
    expect(clientInitials("McDonald's")).toBe('MC')
    expect(clientInitials('Jollibee')).toBe('JO')
  })
  it('skips punctuation-only tokens and keeps digits', () => {
    expect(clientInitials('7-Eleven')).toBe('7E')
    expect(clientInitials('S&R Membership Shopping')).toBe('SM')
  })
  it('falls back to ? for empty/null', () => {
    expect(clientInitials('')).toBe('?')
    expect(clientInitials('   ')).toBe('?')
    expect(clientInitials(null)).toBe('?')
    expect(clientInitials(undefined)).toBe('?')
  })
})

describe('clientHue / clientColor', () => {
  it('is deterministic for the same name', () => {
    expect(clientHue("McDonald's")).toBe(clientHue("McDonald's"))
  })
  it('stays within 0-359', () => {
    for (const n of ["McDonald's", 'Planet Sports', '7-Eleven', 'x']) {
      const h = clientHue(n)
      expect(h).toBeGreaterThanOrEqual(0)
      expect(h).toBeLessThan(360)
    }
  })
  it('differs across (these) different names', () => {
    expect(clientHue("McDonald's")).not.toBe(clientHue('Jollibee'))
  })
  it('clientColor wraps the hue in an hsl() string', () => {
    expect(clientColor('Planet Sports')).toBe(`hsl(${clientHue('Planet Sports')} 55% 45%)`)
  })
  it('handles an empty name without surprises', () => {
    expect(clientHue('')).toBe(0)
    expect(clientColor('')).toBe('hsl(0 55% 45%)')
  })
})

describe('logoExtFor', () => {
  it('maps the three allowed MIME types', () => {
    expect(logoExtFor('image/png')).toBe('png')
    expect(logoExtFor('image/jpeg')).toBe('jpg')
    expect(logoExtFor('image/webp')).toBe('webp')
  })
  it('rejects everything else (svg, gif, pdf)', () => {
    expect(logoExtFor('image/svg+xml')).toBeNull()
    expect(logoExtFor('image/gif')).toBeNull()
    expect(logoExtFor('application/pdf')).toBeNull()
  })
})

describe('logoObjectPath', () => {
  it('builds <clientId>/logo-<ts>.<ext>', () => {
    expect(logoObjectPath('abc-123', 'png', 1765500000000)).toBe('abc-123/logo-1765500000000.png')
  })
})

describe('logoPathFromPublicUrl', () => {
  it('round-trips a public URL back to the object path', () => {
    const url = 'https://zzcbzeivzfwwmotzlkqw.supabase.co/storage/v1/object/public/client-logos/abc-123/logo-1765500000000.png'
    expect(logoPathFromPublicUrl(url)).toBe('abc-123/logo-1765500000000.png')
  })
  it('decodes percent-encoded segments', () => {
    const url = 'https://x.supabase.co/storage/v1/object/public/client-logos/abc/logo%20old.png'
    expect(logoPathFromPublicUrl(url)).toBe('abc/logo old.png')
  })
  it('returns null for URLs outside the client-logos bucket', () => {
    expect(logoPathFromPublicUrl('https://x.supabase.co/storage/v1/object/public/photos/a.jpg')).toBeNull()
    expect(logoPathFromPublicUrl('not a url')).toBeNull()
  })
})

describe('LOGO_MAX_BYTES', () => {
  it('matches the bucket file_size_limit (2 MB)', () => {
    expect(LOGO_MAX_BYTES).toBe(2097152)
  })
})
