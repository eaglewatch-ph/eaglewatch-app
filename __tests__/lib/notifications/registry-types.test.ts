import { describe, it, expect } from 'vitest'
import { metaOrDefault, type NotificationMetaRow } from '@/lib/notifications/registry-types'

describe('metaOrDefault', () => {
  it('returns the row when present', () => {
    const row: NotificationMetaRow = {
      source: 'admin', key: 'dar.unmanned_post', label: 'Unmanned post on DAR',
      description: '', topic: 'DAR & Coverage', severity: 'critical',
      action_required: true, enabled: true, channels: ['in_app','email'],
      mandatory: true, audience: [{ t: 'class_admin', c: 'deployment' }], route_via_registry: false, added_on: '2026-05-20',
    }
    expect(metaOrDefault(row, 'admin', 'dar.unmanned_post')).toEqual(row)
  })
  it('returns a safe default for an unknown key', () => {
    const d = metaOrDefault(null, 'admin', 'dar.brand_new_thing')
    expect(d.label).toBe('dar.brand_new_thing')
    expect(d.topic).toBe('System / Other')
    expect(d.severity).toBe('medium')
    expect(d.action_required).toBe(false)
    expect(d.enabled).toBe(true)
    expect(d.audience).toEqual([])
  })
})

describe('metaOrDefault route_via_registry', () => {
  it('defaults route_via_registry to false for an unseeded kind', () => {
    const m = metaOrDefault(null, 'personal', 'some_new_kind')
    expect(m.route_via_registry).toBe(false)
  })
})
