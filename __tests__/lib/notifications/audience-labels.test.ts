import { describe, it, expect } from 'vitest'
import { audienceLabel, paletteForSource } from '@/lib/notifications/audience-labels'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

describe('audienceLabel', () => {
  it('labels role + classification targets', () => {
    expect(audienceLabel({ t: 'class_admin', c: 'deployment' })).toBe('Deployment Admin')
    expect(audienceLabel({ t: 'class_manager', c: 'manhour' })).toBe('Manhour Manager')
    expect(audienceLabel({ t: 'owner' })).toBe('Owner')
    expect(audienceLabel({ t: 'detachment_supervisor' })).toBe('Detachment supervisor')
    expect(audienceLabel({ t: 'retain' })).toBe('Keep current recipients')
    expect(audienceLabel({ t: 'all_admins' })).toBe('All admins')
  })

  it('counts specific_users and survives a malformed target with no ids[]', () => {
    expect(audienceLabel({ t: 'specific_users', ids: ['a', 'b'] })).toBe('2 specific people')
    expect(audienceLabel({ t: 'specific_users', ids: ['a'] })).toBe('1 specific person')
    // A seed/import can produce a specific_users target with no ids[] (it bypasses
    // validateRegistryPatch). The label MUST NOT throw — `t.ids.length` on undefined
    // error-boundaried the whole admin Notification Settings page.
    expect(audienceLabel({ t: 'specific_users' } as AudienceTarget)).toBe('0 specific people')
  })
})
describe('paletteForSource', () => {
  it('admin source offers no contextual targets', () => {
    const keys = paletteForSource('admin').map(o => o.t)
    expect(keys).toContain('class_admin')
    expect(keys).toContain('class_manager')
    expect(keys).not.toContain('coguards')
  })
  it('personal source offers contextual targets', () => {
    const keys = paletteForSource('personal').map(o => o.t)
    expect(keys).toContain('coguards')
    expect(keys).toContain('subject_guard')
  })
  it('admin and personal sources both offer all_admins', () => {
    expect(paletteForSource('admin').map(o => o.t)).toContain('all_admins')
    expect(paletteForSource('personal').map(o => o.t)).toContain('all_admins')
  })
})
