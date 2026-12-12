import { describe, it, expect } from 'vitest'
import { findNotificationMisconfigs, type RegistryRow } from '../notification-misconfig'

// A well-formed, fully-delivering row — the baseline that must NEVER be flagged.
const OK_ROW: RegistryRow = {
  source: 'admin',
  key: 'dar.unmanned_post',
  label: 'Unmanned post on DAR',
  enabled: true,
  route_via_registry: true,
  channels: ['in_app', 'email'],
  audience: [{ t: 'class_admin', c: 'deployment' }],
}

describe('findNotificationMisconfigs', () => {
  it('does not flag well-formed, deliverable rows', () => {
    expect(findNotificationMisconfigs([OK_ROW])).toEqual([])
  })

  it('does not flag a disabled row with no channel (intentional off state)', () => {
    expect(
      findNotificationMisconfigs([{ ...OK_ROW, enabled: false, channels: [] }]),
    ).toEqual([])
  })

  it('does not flag a preview-only (route_via_registry=false) row with empty audience', () => {
    // route_via_registry=false => audience is cosmetic; recipient is resolved in
    // code, so an empty audience here is fine.
    expect(
      findNotificationMisconfigs([{ ...OK_ROW, route_via_registry: false, audience: [] }]),
    ).toEqual([])
  })

  it('flags a malformed specific_users target (no ids[]) as danger', () => {
    const out = findNotificationMisconfigs([
      // The exact shape of the bad seed row that crashed the settings page.
      { ...OK_ROW, key: 'website.lead_assigned', audience: [{ t: 'specific_users' } as never] },
    ])
    expect(out).toHaveLength(1)
    expect(out[0].severity).toBe('danger')
    expect(out[0].id).toBe('admin:website.lead_assigned')
    expect(out[0].subText).toContain('Invalid recipient setting')
    expect(out[0].href).toBe('/dashboard/admin/notifications/settings')
  })

  it('flags an enabled row with no delivery channel as warn', () => {
    const out = findNotificationMisconfigs([{ ...OK_ROW, channels: [] }])
    expect(out).toHaveLength(1)
    expect(out[0].severity).toBe('warn')
    expect(out[0].subText).toContain('no delivery channel')
  })

  it('flags custom routing with an empty audience as warn', () => {
    const out = findNotificationMisconfigs([{ ...OK_ROW, route_via_registry: true, audience: [] }])
    expect(out).toHaveLength(1)
    expect(out[0].severity).toBe('warn')
    expect(out[0].subText).toContain('no recipients chosen')
  })

  it('joins multiple reasons on one row and keeps the worst severity', () => {
    // Enabled + no channel (warn) AND malformed audience (danger) on one row.
    const out = findNotificationMisconfigs([
      { ...OK_ROW, channels: [], audience: [{ t: 'class_admin' } as never] },
    ])
    expect(out).toHaveLength(1)
    expect(out[0].severity).toBe('danger')
    expect(out[0].subText).toContain('Invalid recipient setting')
    expect(out[0].subText).toContain('no delivery channel')
  })

  it('sorts danger before warn', () => {
    const warnRow: RegistryRow = { ...OK_ROW, key: 'b.warn', label: 'B warn', channels: [] }
    const dangerRow: RegistryRow = {
      ...OK_ROW, key: 'a.danger', label: 'A danger', audience: [{ t: 'specific_users' } as never],
    }
    const out = findNotificationMisconfigs([warnRow, dangerRow])
    expect(out.map((i) => i.severity)).toEqual(['danger', 'warn'])
  })
})
