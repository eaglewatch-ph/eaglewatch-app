import { describe, it, expect } from 'vitest'
import { validateRegistryPatch } from '@/lib/notifications/registry-validate'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

const aud = (a: unknown) => validateRegistryPatch({ audience: a as AudienceTarget[] })

describe('validateRegistryPatch PR3 targets', () => {
  it('accepts assignee', () => expect(aud([{ t: 'assignee' }]).ok).toBe(true))
  it('accepts valid external_emails', () =>
    expect(aud([{ t: 'external_emails', emails: ['ops@eaglewatch.ph'] }]).ok).toBe(true))
  it('rejects external_emails without emails[]', () =>
    expect(aud([{ t: 'external_emails' }]).ok).toBe(false))
  it('rejects empty external_emails list', () =>
    expect(aud([{ t: 'external_emails', emails: [] }]).ok).toBe(false))
  it('rejects malformed address', () =>
    expect(aud([{ t: 'external_emails', emails: ['not-an-email'] }]).ok).toBe(false))
  it('rejects more than 10 addresses', () => {
    const emails = Array.from({ length: 11 }, (_, i) => `a${i}@x.ph`)
    expect(aud([{ t: 'external_emails', emails }]).ok).toBe(false)
  })
})
