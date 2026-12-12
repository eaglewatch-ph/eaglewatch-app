import { describe, it, expect } from 'vitest'
import { adminNotificationActions, adminNotificationHref, reviewPlacementHref } from '@/lib/notifications/admin-notification-href'

describe('data-completeness digest (B1-2)', () => {
  const KEY = 'detachment.data_completeness_digest'
  it('only missing Client IDs -> the Companies "No Client ID" view', () => {
    expect(adminNotificationHref(KEY, 'Clients & Detachments', { count: 0, missing_client_ids: 3 })).toBe('/dashboard/admin/clients/companies?missing=1')
  })
  it('with gap sites it keeps its usual target', () => {
    const usual = adminNotificationHref(KEY, 'Clients & Detachments', { count: 2 })
    expect(adminNotificationHref(KEY, 'Clients & Detachments', { count: 2, missing_client_ids: 3 })).toBe(usual)
  })
})

describe('adminNotificationHref — stuck transfer (guard_request.transfer_stuck)', () => {
  const KEY = 'guard_request.transfer_stuck'
  const ID = '11111111-2222-4333-8444-555555555555'
  it('opens the request itself', () => {
    expect(adminNotificationHref(KEY, 'Deployment', { request_id: ID })).toBe(`/dashboard/admin/deployment/guard-request/${ID}`)
  })
  it('falls back to the requests queue without a usable id (a non-UUID is never put in a URL)', () => {
    expect(adminNotificationHref(KEY, 'Deployment', { request_id: '../x' })).toBe('/dashboard/admin/deployment/guard-request')
    expect(adminNotificationHref(KEY, 'Deployment', null)).toBe('/dashboard/admin/deployment/guard-request')
  })
})

describe('adminNotificationHref — pending login (account_link_pending)', () => {
  const KEY = 'account_link_pending'
  const ID = '11111111-2222-4333-8444-555555555555'
  it('names the exact login, so two logins with the same name + guard code are told apart', () => {
    expect(adminNotificationHref(KEY, 'Accounts & Access', { profile_id: ID })).toBe(`/dashboard/admin/users?login=${ID}#unlinked-accounts`)
  })
  it('falls back to the Unlinked section without a usable id (a non-UUID is never put in a URL)', () => {
    expect(adminNotificationHref(KEY, 'Accounts & Access', { profile_id: '../x' })).toBe('/dashboard/admin/users#unlinked-accounts')
    expect(adminNotificationHref(KEY, 'Accounts & Access', null)).toBe('/dashboard/admin/users#unlinked-accounts')
  })
})

describe('adminNotificationHref — website kinds', () => {
  it('links a new inquiry to the inquiries tab + row', () => {
    expect(adminNotificationHref('website.new_inquiry', 'Website & Leads', { resource_id: 'abc' }))
      .toBe('/dashboard/admin/website-leads?tab=inquiries&row=abc')
  })
  it('links a new application to the applications tab + row', () => {
    expect(adminNotificationHref('website.new_application', 'Website & Leads', { resource_id: 'xyz' }))
      .toBe('/dashboard/admin/website-leads?tab=applications&row=xyz')
  })
  it('falls back to the inbox for the topic without a payload id', () => {
    expect(adminNotificationHref('website.unknown', 'Website & Leads', null))
      .toBe('/dashboard/admin/website-leads')
  })
})

describe('adminNotificationHref — shift-time changes', () => {
  it('links the SA shift-time notice to the review page', () => {
    expect(adminNotificationHref('detachment.shift_time_changed', 'Deployment', { detachment_id: 'd1' }))
      .toBe('/dashboard/admin/clients/idof/shift-changes')
  })
})

describe('adminNotificationHref — automatic store close', () => {
  const ID = '7b0e2a54-3f1c-4a8e-9d21-5c6f8a1b2c3d'
  it('opens the store profile page', () => {
    expect(adminNotificationHref('detachment.auto_closed', 'Deployment', { closure_id: '4', detachment_id: ID }))
      .toBe(`/dashboard/admin/clients/detachments/${ID}`)
  })
  it('never puts a non-UUID in the URL; falls back to the Anomalies drill page', () => {
    expect(adminNotificationHref('detachment.auto_closed', 'Deployment', { detachment_id: '../x' }))
      .toBe('/dashboard/admin/anomalies/ended-manhours-still-active')
    expect(adminNotificationHref('detachment.auto_closed', 'Deployment', null))
      .toBe('/dashboard/admin/anomalies/ended-manhours-still-active')
  })
})

describe('adminNotificationHref — unfinished 201 import', () => {
  it('opens the Import page, where the batch is finished or discarded', () => {
    expect(adminNotificationHref('doc201_import.unfinished', 'Deployment', { importIds: ['x'], stopped: 1, superseded: 0 }))
      .toBe('/dashboard/admin/deployment/expiring-files/import')
  })
})

describe('weekly licence-change digest', () => {
  it('opens the Overview card of licence changes made without the 201 screens', () => {
    expect(adminNotificationHref('doc201.license_offscreen_digest', 'Deployment', { count: 3, week: '2026-11-09' }))
      .toBe('/dashboard/admin/deployment/expiring-files?tab=overview#license-offscreen')
  })
})

describe('weekly overdue hard-copy digest', () => {
  it('opens the Overview Overdue promises view at the Hard copies card', () => {
    expect(adminNotificationHref('doc201.overdue_promises_digest', 'Deployment', { count: 4 }))
      .toBe('/dashboard/admin/deployment/expiring-files?tab=overview&copyview=overdue#hard-copies')
  })
})

describe('adminNotificationHref — McDo form sending', () => {
  const KINDS = [
    'form_changed', 'send_failing', 'ai_unavailable', 'uncertain',
    'canary_ready', 'stalled', 'new_cap_reached', 'reconcile_repaired',
  ]
  it.each(KINDS)('mcdo_form.%s opens the admin McDo UIR Stats page', (kind) => {
    expect(adminNotificationHref(`mcdo_form.${kind}`, 'McDo form sending', null))
      .toBe('/dashboard/admin/mcdo-uir-stats')
  })
})

describe('adminNotificationHref - nightly loan return check', () => {
  const KEY = 'deployment.loan_return_check'
  const BASE = '/dashboard/admin/deployment/guard-movement/borrowed?filter=returned'
  it('opens Borrowed Guards (Returned) searched by the guard code', () => {
    expect(adminNotificationHref(KEY, 'Deployment', { guard_id: 'g1', guard_code: 'EW-0123', reason: 'not_moved', loans_closed: 1 }))
      .toBe(`${BASE}&q=EW-0123`)
  })
  it('encodes the code', () => {
    expect(adminNotificationHref(KEY, 'Deployment', { guard_code: 'A B&C/1' })).toBe(`${BASE}&q=A%20B%26C%2F1`)
  })
  it('without a guard code it still opens the Returned filter', () => {
    expect(adminNotificationHref(KEY, 'Deployment', { guard_code: null })).toBe(BASE)
    expect(adminNotificationHref(KEY, 'Deployment', null)).toBe(BASE)
  })
})

describe('adminNotificationHref - nightly loan return had errors', () => {
  it('opens Cron Health (topic System has no fallback), with or without a payload', () => {
    const KEY = 'deployment.loan_return_errors'
    expect(adminNotificationHref(KEY, 'System', { errors: 2, returned: 5, skipped: 0, first_sqlstate: '23514' })).toBe('/dashboard/admin/cron-health')
    expect(adminNotificationHref(KEY, 'System', null)).toBe('/dashboard/admin/cron-health')
  })
})

describe('adminNotificationActions — Review placement (#1907)', () => {
  const GUARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const HREF = `/dashboard/admin/deployment/guard-movement?new=${GUARD}&type=assignment_order&review=placement`

  it.each(['not_moved', 'several_loans'])('a loan return check (%s) carries the shortcut to the Assignment Order form', (reason) => {
    expect(adminNotificationActions('deployment.loan_return_check', { guard_id: GUARD, guard_code: 'G-1', reason })).toEqual([
      { label: 'Review placement', href: HREF },
    ])
  })

  it('keeps the primary link unchanged (Borrowed Guards, Returned filter)', () => {
    expect(adminNotificationHref('deployment.loan_return_check', 'Deployment', { guard_id: GUARD, guard_code: 'G-1' }))
      .toBe('/dashboard/admin/deployment/guard-movement/borrowed?filter=returned&q=G-1')
  })

  it('no action for other kinds, a missing payload, or a guard id that is not a uuid', () => {
    expect(adminNotificationActions('cron.health_alert', { guard_id: GUARD })).toEqual([])
    expect(adminNotificationActions('deployment.loan_return_check', null)).toEqual([])
    expect(adminNotificationActions('deployment.loan_return_check', { guard_id: 'x/../y' })).toEqual([])
    expect(reviewPlacementHref(42)).toBeNull()
    expect(reviewPlacementHref(GUARD)).toBe(HREF)
  })
})

describe('adminNotificationHref — Beyond 12 hours report notices', () => {
  const REPORT = '44444444-4444-4444-8444-444444444444'
  it.each(['beyond_12_filed', 'beyond_12_finalized', 'beyond_12_updated', 'beyond_12_reopened', 'beyond_12_initial_overdue'])('%s opens the report', (key) => {
    expect(adminNotificationHref(key, 'DAR & Coverage', { report_id: REPORT })).toBe(`/dashboard/reports/beyond-12-hours/${REPORT}`)
  })
  it('falls back to the list without a (valid) report id, never to the DAR dashboard', () => {
    expect(adminNotificationHref('beyond_12_filed', 'DAR & Coverage', null)).toBe('/dashboard/reports/beyond-12-hours')
    expect(adminNotificationHref('beyond_12_updated', 'DAR & Coverage', { report_id: '../x' })).toBe('/dashboard/reports/beyond-12-hours')
  })
})

describe('adminNotificationHref — address flag opened', () => {
  it("opens HR's Address flags queue on the standalone route every admin can reach", () => {
    expect(adminNotificationHref('accessibility_address_flag_opened', 'Deployment', { event_id: 1 }))
      .toBe('/dashboard/admin/address-flags')
  })
})
