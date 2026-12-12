import { describe, it, expect } from 'vitest'
import { buildTestEmail } from './test-email'
import type { NotificationMetaRow } from './registry-types'

function row(p: Partial<NotificationMetaRow>): NotificationMetaRow {
  return {
    source: 'personal', key: 'request_materialized', label: 'Request materialized',
    description: '', topic: 'Requests', severity: 'medium', action_required: false,
    enabled: true, channels: ['in_app', 'email'], mandatory: false, audience: [],
    route_via_registry: true, added_on: null, ...p,
  }
}
const APP = 'https://ewiapp.eaglewatch.ph'
const UID = '00000000-0000-0000-0000-000000000000'

describe('buildTestEmail', () => {
  it('renders a personal/request kind via buildEmailContent', () => {
    const { subject, html } = buildTestEmail(row({ source: 'personal', key: 'request_approved' }), UID, APP)
    expect(subject).toMatch(/^\[TEST\]/)
    expect(html.length).toBeGreaterThan(50)
    expect(html).toMatch(/test copy/i)
  })
  it('renders a movement kind', () => {
    const { subject, html } = buildTestEmail(row({ source: 'personal', key: 'movement_filed', label: 'Movement filed' }), UID, APP)
    expect(subject).toMatch(/^\[TEST\]/)
    expect(html.length).toBeGreaterThan(50)
  })
  it('renders an admin/digest kind via the admin body', () => {
    const { subject, html } = buildTestEmail(
      row({ source: 'admin', key: 'manhour.idof_hours_drift_digest', label: 'IDOF hours drift digest' }), UID, APP)
    expect(subject).toMatch(/^\[TEST\].*drift/i)
    expect(html).toMatch(/Open admin inbox/)
  })
  it('renders an unknown kind via the generic fallback', () => {
    const { subject, html } = buildTestEmail(row({ source: 'personal', key: 'totally_unknown_kind', label: 'Unknown' }), UID, APP)
    expect(subject).toMatch(/^\[TEST\]/)
    expect(html.length).toBeGreaterThan(50)
  })
})
