import { describe, it, expect } from 'vitest'
import { adminNotificationHref } from '@/lib/notifications/admin-notification-href'

describe('adminNotificationHref', () => {
  it('prefers a payload-carried DAR deep link', () => {
    expect(
      adminNotificationHref('dar.unmanned_post', 'DAR & Coverage', {
        dar_url: '/dashboard/admin/deployment/dar/abc/2026-05-26',
      }),
    ).toBe('/dashboard/admin/deployment/dar/abc/2026-05-26')
  })

  it('uses idof_url for review-requested', () => {
    expect(
      adminNotificationHref('dar.idof_review_requested', 'DAR & Coverage', {
        idof_url: '/dashboard/admin/clients/detachments/abc?tab=manhours',
        dar_url: '/dashboard/admin/deployment/dar/abc/2026-05-26',
      }),
    ).toBe('/dashboard/admin/clients/detachments/abc?tab=manhours')
  })

  it('keeps the existing account + awol routes', () => {
    expect(adminNotificationHref('account_link_pending', 'Accounts & Access', null)).toBe(
      '/dashboard/admin/users#unlinked-accounts',
    )
    expect(adminNotificationHref('awol.batch_ready', 'Compliance & Discipline', null)).toBe(
      '/dashboard/admin/deployment/awol-notices/batch',
    )
    expect(adminNotificationHref('awol.batch_reminder', 'Compliance & Discipline', null)).toBe(
      '/dashboard/admin/deployment/awol-notices/batch',
    )
    expect(adminNotificationHref('awol.guard_permanent', 'Compliance & Discipline', null)).toBe(
      '/dashboard/admin/deployment/awol-notices/resolved',
    )
  })

  it('routes IAS escalations to discipline cases', () => {
    expect(
      adminNotificationHref('arrival.escalate_ias', 'Compliance & Discipline', { ias_id: 'x' }),
    ).toBe('/dashboard/admin/discipline-cases')
    expect(
      adminNotificationHref('manhour.single_post_escalate_ias', 'Compliance & Discipline', {
        ias_id: 'x',
      }),
    ).toBe('/dashboard/admin/discipline-cases')
  })

  it('routes allowance + training kinds', () => {
    expect(adminNotificationHref('allowance_tier_crossed', 'Allowance & Pay', null)).toBe(
      '/dashboard/admin/human-resources/supervisors?view=allowance',
    )
    expect(adminNotificationHref('training.guard_stuck', 'Onboarding & Training', null)).toBe(
      '/dashboard/admin/training/dashboard',
    )
  })

  it('routes the 201-list kinds to the tab that shows the freshness chips', () => {
    // 'Deployment' is not in the topic-fallback switch, so each of these needs
    // its own case — without one they land in the inbox unclickable.
    for (const kind of [
      'doc201_import.stale',
      'doc201_import.columns_dropped',
      'doc201_import.column_stale',
    ]) {
      expect(adminNotificationHref(kind, 'Deployment', null)).toBe(
        '/dashboard/admin/deployment/expiring-files?tab=overview#freshness',
      )
    }
    expect(adminNotificationHref('doc201_renewal.aging', 'Deployment', null)).toBe(
      '/dashboard/admin/deployment/expiring-files?tab=renewals',
    )
  })

  it('falls back to a topic route for an unknown kind in a known topic', () => {
    expect(adminNotificationHref('dar.some_future_kind', 'DAR & Coverage', null)).toBe(
      '/dashboard/admin/manhour/dar',
    )
  })

  it('routes report.reassigned to the correct queue by payload.kind', () => {
    expect(
      adminNotificationHref('report.reassigned', 'Reports & Incidents', { kind: 'uir', count: 3 }),
    ).toBe('/dashboard/reports/securityassistant/uir')
    expect(
      adminNotificationHref('report.reassigned', 'Reports & Incidents', {
        kind: 'critical_incident',
        count: 1,
      }),
    ).toBe('/dashboard/reports/securityassistant/critical-incident')
    // Missing kind → falls back to UIR (safe default)
    expect(adminNotificationHref('report.reassigned', 'Reports & Incidents', {})).toBe(
      '/dashboard/reports/securityassistant/uir',
    )
  })

  it('routes cron health alerts to the Cron Health page (topic is System, no payload URL)', () => {
    expect(
      adminNotificationHref('cron.health_alert', 'System', {
        job: 'ddo-automation',
        verdict: 'stale',
      }),
    ).toBe('/dashboard/admin/cron-health')
  })

  it('routes the augmentation-workflow admin kinds', () => {
    expect(adminNotificationHref('augmentation_filed', 'Deployment', null)).toBe(
      '/dashboard/admin/clients/idof/augmentation',
    )
    expect(adminNotificationHref('augmentation_closeout_summary', 'Deployment', null)).toBe(
      '/dashboard/admin/clients/idof',
    )
    expect(adminNotificationHref('augmentation_stale_pending', 'Deployment', null)).toBe(
      '/dashboard/admin/clients/idof/augmentation',
    )
    expect(adminNotificationHref('augmentation_closeout_due', 'Deployment', null)).toBe(
      '/dashboard/admin/clients/idof/augmentation',
    )
  })

  it('routes the weekly Accounting reminder to the Waiting on Accounting tab', () => {
    expect(adminNotificationHref('idof.accounting_waiting', 'Deployment', null)).toBe(
      '/dashboard/admin/clients/idof/waiting-on-accounting',
    )
  })

  it('returns null for an unknown kind with no known topic', () => {
    expect(adminNotificationHref('mystery', 'Nope', null)).toBeNull()
    expect(adminNotificationHref('mystery', null, null)).toBeNull()
  })

  // post_proposal_filed sits under 'DAR & Coverage', whose topic fallback is the
  // DAR dashboard — NOT where a proposal is reviewed. These assertions fail if
  // the kind-specific case is removed and the row falls through again.
  it('deep-links a filed post proposal to the review queue, not the DAR fallback', () => {
    const href = adminNotificationHref('post_proposal_filed', 'DAR & Coverage', {
      detachment_id: 'det-1',
      proposal_id: 'p-1',
    })
    expect(href).toBe('/dashboard/admin/clients/idof/post-proposals?det=det-1')
    expect(href).not.toBe('/dashboard/admin/manhour/dar')
  })

  it('falls back to the unfiltered queue when the payload carries no detachment', () => {
    expect(adminNotificationHref('post_proposal_filed', 'DAR & Coverage', {})).toBe(
      '/dashboard/admin/clients/idof/post-proposals',
    )
    expect(adminNotificationHref('post_proposal_filed', 'DAR & Coverage', null)).toBe(
      '/dashboard/admin/clients/idof/post-proposals',
    )
  })
})

describe('adminNotificationHref — sa_payroll.correction_requested', () => {
  const ID = 'c0000000-0000-4000-8000-000000000001'
  it('deep-links the request on the Corrections page when payload.correctionId is a UUID', () => {
    expect(adminNotificationHref('sa_payroll.correction_requested', 'System / Other', { correctionId: ID }))
      .toBe(`/dashboard/reports/admin/sa-payroll/corrections?correction=${ID}`)
  })
  it('a non-UUID (or missing) id is never put in a URL', () => {
    for (const bad of ['x&evil=1', ID + ',id.neq.x', '', 7, null, undefined, [ID]]) {
      expect(adminNotificationHref('sa_payroll.correction_requested', null, { correctionId: bad })).toBe('/dashboard/reports/admin/sa-payroll/corrections')
    }
    expect(adminNotificationHref('sa_payroll.correction_requested', null, null)).toBe('/dashboard/reports/admin/sa-payroll/corrections')
  })
})
