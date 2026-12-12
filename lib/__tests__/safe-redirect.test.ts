import { describe, it, expect } from 'vitest'
import { sanitizeNextPath, withQueryParam } from '../safe-redirect'

describe('sanitizeNextPath — accepts real deep links', () => {
  it('keeps a plain dashboard path', () => {
    expect(sanitizeNextPath('/dashboard/documents')).toBe('/dashboard/documents')
  })
  it('keeps the query string — deep links carry their own params', () => {
    expect(sanitizeNextPath('/dashboard/admin/manhour/dar?date=2026-08-11&shift=day'))
      .toBe('/dashboard/admin/manhour/dar?date=2026-08-11&shift=day')
  })
  it('keeps the dashboard root itself', () => {
    expect(sanitizeNextPath('/dashboard')).toBe('/dashboard')
  })
  it('drops the fragment (never sent to the server anyway)', () => {
    expect(sanitizeNextPath('/dashboard/notifications#inbox')).toBe('/dashboard/notifications')
  })
  it('trims surrounding whitespace', () => {
    expect(sanitizeNextPath('  /dashboard/training  ')).toBe('/dashboard/training')
  })
  it('preserves percent-encoded segments', () => {
    expect(sanitizeNextPath('/dashboard/admin/clients/detachments?q=SM%20North'))
      .toBe('/dashboard/admin/clients/detachments?q=SM%20North')
  })
})

describe('sanitizeNextPath — rejects open redirects', () => {
  it('rejects an absolute URL', () => {
    expect(sanitizeNextPath('https://evil.com/dashboard')).toBeNull()
  })
  it('rejects a scheme-relative URL', () => {
    expect(sanitizeNextPath('//evil.com')).toBeNull()
    expect(sanitizeNextPath('///evil.com')).toBeNull()
  })
  it('rejects a backslash scheme-relative URL — browsers normalise \\ to /', () => {
    expect(sanitizeNextPath('/\\evil.com')).toBeNull()
    expect(sanitizeNextPath('\\\\evil.com')).toBeNull()
  })
  it('rejects javascript: and data: payloads', () => {
    expect(sanitizeNextPath('javascript:alert(1)')).toBeNull()
    expect(sanitizeNextPath('data:text/html,<script>alert(1)</script>')).toBeNull()
  })
  it('rejects CR/LF (response splitting)', () => {
    expect(sanitizeNextPath('/dashboard\r\nLocation: https://evil.com')).toBeNull()
  })
  it('rejects a NUL byte', () => {
    expect(sanitizeNextPath('/dashboard\u0000/x')).toBeNull()
  })
})

describe('sanitizeNextPath — rejects anything outside /dashboard', () => {
  it('rejects a sibling app path', () => {
    expect(sanitizeNextPath('/accessibility/new')).toBeNull()
    expect(sanitizeNextPath('/login')).toBeNull()
  })
  it('rejects traversal back out of /dashboard', () => {
    expect(sanitizeNextPath('/dashboard/../evil')).toBeNull()
    expect(sanitizeNextPath('/dashboard/../../evil')).toBeNull()
  })
  it('rejects a prefix that only looks like /dashboard', () => {
    expect(sanitizeNextPath('/dashboardx/evil')).toBeNull()
  })
  it('rejects percent-encoded traversal that decodes outside', () => {
    // "/%2f%2fevil.com" keeps its literal pathname (no host is parsed), so it
    // simply fails the /dashboard allowlist rather than becoming external.
    expect(sanitizeNextPath('/%2f%2fevil.com')).toBeNull()
  })
})

describe('sanitizeNextPath — rejects junk input', () => {
  it('rejects empty, whitespace, null and undefined', () => {
    expect(sanitizeNextPath('')).toBeNull()
    expect(sanitizeNextPath('   ')).toBeNull()
    expect(sanitizeNextPath(null)).toBeNull()
    expect(sanitizeNextPath(undefined)).toBeNull()
  })
  it('rejects a non-string (a repeated ?next= arrives as an array)', () => {
    expect(sanitizeNextPath(['/dashboard'] as unknown as string)).toBeNull()
  })
  it('rejects an over-long path rather than truncating it', () => {
    expect(sanitizeNextPath('/dashboard/' + 'a'.repeat(600))).toBeNull()
  })
})

describe('withQueryParam', () => {
  it('adds the param to a bare path', () => {
    expect(withQueryParam('/dashboard/reports/guard', 'flash', 'accessibility_submitted'))
      .toBe('/dashboard/reports/guard?flash=accessibility_submitted')
  })
  it('preserves the deep link’s own params', () => {
    expect(withQueryParam('/dashboard/admin/manhour/dar?date=2026-08-11', 'flash', 'ok'))
      .toBe('/dashboard/admin/manhour/dar?date=2026-08-11&flash=ok')
  })
  it('replaces an existing value rather than duplicating the key', () => {
    expect(withQueryParam('/dashboard?flash=stale', 'flash', 'fresh'))
      .toBe('/dashboard?flash=fresh')
  })
})
