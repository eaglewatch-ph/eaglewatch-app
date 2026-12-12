import { describe, it, expect } from 'vitest'
import { SETTINGS_TABS, activeSettingsTabHref } from '@/lib/admin/settings-tabs'

describe('SETTINGS_TABS', () => {
  it('has the sections with Audit Log super-admin-only and Email Activity super-admin/dept-mgr', () => {
    expect(SETTINGS_TABS.map((t) => t.href)).toEqual([
      '/dashboard/admin/settings',
      '/dashboard/admin/notifications/settings',
      '/dashboard/admin/notifications/email-log',
      '/dashboard/admin/audit-log',
      '/dashboard/admin/cron-health',
    ])
    const audit = SETTINGS_TABS.find((t) => t.href === '/dashboard/admin/audit-log')
    expect(audit?.superAdminOnly).toBe(true)
    const notif = SETTINGS_TABS.find((t) => t.href === '/dashboard/admin/notifications/settings')
    expect(notif?.label).toBe('Notification Rules')
    const emailLog = SETTINGS_TABS.find((t) => t.href === '/dashboard/admin/notifications/email-log')
    expect(emailLog?.label).toBe('Email Activity')
    expect(emailLog?.superAdminOrDeptMgr).toBe(true)
  })
})

describe('activeSettingsTabHref', () => {
  it('exact General', () => {
    expect(activeSettingsTabHref('/dashboard/admin/settings')).toBe('/dashboard/admin/settings')
  })
  it('General sub-route (admin-classifications)', () => {
    expect(activeSettingsTabHref('/dashboard/admin/settings/admin-classifications')).toBe('/dashboard/admin/settings')
  })
  it('Notification Settings is NOT swallowed by General', () => {
    expect(activeSettingsTabHref('/dashboard/admin/notifications/settings')).toBe('/dashboard/admin/notifications/settings')
  })
  it('Email Activity resolves to itself (not swallowed by Notification Settings)', () => {
    expect(activeSettingsTabHref('/dashboard/admin/notifications/email-log')).toBe('/dashboard/admin/notifications/email-log')
  })
  it('Audit Log sub-route (dtr-confirmations)', () => {
    expect(activeSettingsTabHref('/dashboard/admin/audit-log/dtr-confirmations')).toBe('/dashboard/admin/audit-log')
  })
  it('Audit Log sub-route (period-locks)', () => {
    expect(activeSettingsTabHref('/dashboard/admin/audit-log/period-locks')).toBe('/dashboard/admin/audit-log')
  })
  it('Cron Health', () => {
    expect(activeSettingsTabHref('/dashboard/admin/cron-health')).toBe('/dashboard/admin/cron-health')
  })
  it('unrelated path → null', () => {
    expect(activeSettingsTabHref('/dashboard/admin/users')).toBeNull()
  })
})
