import { describe, it, expect } from 'vitest'
import { validateRegistryPatch } from '@/lib/notifications/registry-validate'

describe('validateRegistryPatch', () => {
  it('accepts a well-formed patch', () => {
    const r = validateRegistryPatch({ enabled: false, channels: ['in_app'], severity: 'high',
      mandatory: true, topic: 'DAR & Coverage', audience: [{ t: 'class_admin', c: 'deployment' }] })
    expect(r.ok).toBe(true)
  })
  it('rejects an unknown channel', () => {
    const r = validateRegistryPatch({ channels: ['sms' as any] })
    expect(r.ok).toBe(false)
  })
  it('rejects an unknown severity', () => {
    const r = validateRegistryPatch({ severity: 'urgent' as any })
    expect(r.ok).toBe(false)
  })
  it('rejects a malformed audience target', () => {
    const r = validateRegistryPatch({ audience: [{ t: 'nope' } as any] })
    expect(r.ok).toBe(false)
  })
  it('accepts an empty patch (partial patches are valid)', () => {
    expect(validateRegistryPatch({}).ok).toBe(true)
  })
  it('accepts an empty channels array (a disabled notification has no channels)', () => {
    expect(validateRegistryPatch({ channels: [] }).ok).toBe(true)
  })
  it('accepts an all_admins audience target', () => {
    expect(validateRegistryPatch({ audience: [{ t: 'all_admins' }] }).ok).toBe(true)
  })
  it('accepts a classification target naming a real department', () => {
    expect(validateRegistryPatch({ audience: [{ t: 'class_admin', c: 'hr' }] }).ok).toBe(true)
    expect(validateRegistryPatch({ audience: [{ t: 'class_manager', c: 'deployment' }] }).ok).toBe(true)
  })
  it('rejects a classification outside ADMIN_CLASSIFICATIONS', () => {
    // The three values that were live in notification_registry and could never
    // match a profile — 'human-resources' is a misspelling of 'hr'.
    for (const c of ['human-resources', 'training', 'clients']) {
      // `as any`: AudienceTarget['c'] is already AdminClassification, so these
      // are unrepresentable in TS — they entered via SQL seed INSERTs, which
      // bypass this validator entirely. The runtime guard is the backstop.
      const r = validateRegistryPatch({ audience: [{ t: 'class_admin', c } as any] })
      expect(r.ok, c).toBe(false)
      if (!r.ok) expect(r.error).toContain(c)
    }
  })
})
