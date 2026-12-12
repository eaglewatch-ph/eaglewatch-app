// lib/dashboard/__tests__/inbox-href.test.ts
import { describe, it, expect } from 'vitest'
import { inboxItemHref } from '@/lib/dashboard/inbox-href'

describe('inboxItemHref', () => {
  it('routes guard_request to its detail page', () => {
    expect(inboxItemHref({ resource_type: 'guard_request', resource_id: 'abc-123' }))
      .toBe('/dashboard/admin/deployment/guard-request/abc-123')
  })

  it('routes guard_movement to its detail page', () => {
    expect(inboxItemHref({ resource_type: 'guard_movement', resource_id: 'm-1' }))
      .toBe('/dashboard/admin/deployment/guard-movement/m-1')
  })

  it('routes detachment (singular) to its detail page', () => {
    expect(inboxItemHref({ resource_type: 'detachment', resource_id: 'd-1' }))
      .toBe('/dashboard/admin/clients/detachments/d-1')
  })

  it('routes detachments (plural — actual DB value) to its detail page', () => {
    expect(inboxItemHref({ resource_type: 'detachments', resource_id: 'd-1' }))
      .toBe('/dashboard/admin/clients/detachments/d-1')
  })

  it('routes employee to its profile', () => {
    expect(inboxItemHref({ resource_type: 'employee', resource_id: 'e-1' }))
      .toBe('/dashboard/admin/human-resources/employees/e-1')
  })

  it('routes cron alerts to the cron health page', () => {
    expect(inboxItemHref({ resource_type: 'cron', resource_id: null }))
      .toBe('/dashboard/admin/cron-health')
  })

  it('routes period_lock to the audit log page (no dedicated period-locks page exists)', () => {
    expect(inboxItemHref({ resource_type: 'period_lock', resource_id: 'pl-1' }))
      .toBe('/dashboard/admin/audit-log')
  })

  it('routes dmc_cell to fallback (composite id, no direct route)', () => {
    expect(inboxItemHref({ resource_type: 'dmc_cell', resource_id: 'some-id' }))
      .toBe('/dashboard/admin/notifications')
  })

  it('falls back to /dashboard/admin/notifications for unknown types', () => {
    expect(inboxItemHref({ resource_type: 'unknown_xyz', resource_id: 'x-1' }))
      .toBe('/dashboard/admin/notifications')
  })

  it('falls back when resource_type is null', () => {
    expect(inboxItemHref({ resource_type: null, resource_id: null }))
      .toBe('/dashboard/admin/notifications')
  })

  it('falls back when resource_id is null even with known type', () => {
    expect(inboxItemHref({ resource_type: 'guard_request', resource_id: null }))
      .toBe('/dashboard/admin/notifications')
  })
})
