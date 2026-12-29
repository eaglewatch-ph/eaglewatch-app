import { describe, it, expect } from 'vitest'
import { supervisorNotificationHref } from '@/lib/notifications/supervisor-notification-href'

const DET = 'det-123'

describe('supervisorNotificationHref', () => {
  it('deep-links DAR kinds to the DC portal for the work_date', () => {
    expect(
      supervisorNotificationHref('dar.deadline_missed', 'DAR & Coverage', { work_date: '2026-06-10' }, DET),
    ).toBe('/dashboard/supervisors-portal/daily-reports/2026-06-10/dar?det=det-123')
  })

  it('falls back to daily-reports when a DAR kind lacks work_date or detachment', () => {
    expect(supervisorNotificationHref('dar.coverage_granted', 'DAR & Coverage', {}, DET)).toBe(
      '/dashboard/supervisors-portal/daily-reports',
    )
    expect(
      supervisorNotificationHref('dar.deadline_missed', 'DAR & Coverage', { work_date: '2026-06-10' }, null),
    ).toBe('/dashboard/supervisors-portal/daily-reports')
  })

  it('routes crosscheck + training kinds to their portal pages', () => {
    expect(supervisorNotificationHref('crosscheck.audit_pending', 'Compliance & Discipline', {}, DET)).toBe(
      '/dashboard/supervisors-portal/manhour-audits',
    )
    expect(supervisorNotificationHref('training.guard_stuck', 'Onboarding & Training', {}, DET)).toBe(
      '/dashboard/supervisors-portal/training',
    )
  })

  it('routes awol supervisor kinds to the det-scoped roster', () => {
    expect(supervisorNotificationHref('awol_confirmed', 'Compliance & Discipline', {}, DET)).toBe(
      '/dashboard/supervisors-portal/roster?det=det-123',
    )
  })

  it('routes movement_flagged to the flagged-filtered movements-requests tab (det carried)', () => {
    expect(supervisorNotificationHref('movement_flagged', 'Movements', {}, DET)).toBe(
      '/dashboard/supervisors-portal/movements-requests?det=det-123&mv_status=flagged',
    )
    expect(supervisorNotificationHref('movement_flagged', 'Movements', {}, null)).toBe(
      '/dashboard/supervisors-portal/movements-requests?mv_status=flagged',
    )
  })

  it('falls back to a topic route for an unknown supervisor kind', () => {
    expect(supervisorNotificationHref('training.future', 'Onboarding & Training', {}, DET)).toBe(
      '/dashboard/supervisors-portal/training',
    )
    expect(supervisorNotificationHref('movement_future_kind', 'Movements', {}, DET)).toBe(
      '/dashboard/supervisors-portal/movements-requests',
    )
    expect(supervisorNotificationHref('mystery', null, {}, DET)).toBeNull()
  })

  // Same trap on the supervisor side: the 'DAR & Coverage' topic fallback is the
  // daily-reports index, which does not show the proposal. The detachment-scoped
  // post-setup route does.
  it('sends a reviewed post proposal back to the post-setup editor', () => {
    const href = supervisorNotificationHref(
      'post_proposal_reviewed', 'DAR & Coverage', { proposal_id: 'p-1', approved: true }, 'det-1',
    )
    expect(href).toBe('/dashboard/supervisors-portal/daily-reports/post-setup?det=det-1')
    expect(href).not.toBe('/dashboard/supervisors-portal/daily-reports')
  })

  // Topic is null here on purpose: under 'DAR & Coverage' the topic fallback
  // returns this same path, so the assertion would hold even with the case gone.
  it('degrades to the daily-reports index when the notification has no detachment', () => {
    expect(supervisorNotificationHref('post_proposal_reviewed', null, null, null)).toBe(
      '/dashboard/supervisors-portal/daily-reports',
    )
  })
})

describe('supervisorNotificationHref: beyond_12_initial_overdue_filer', () => {
  const REPORT = '44444444-4444-4444-8444-444444444444'
  it('opens the edit page of the report (Complete as Final) for a valid report id', () => {
    expect(supervisorNotificationHref('beyond_12_initial_overdue_filer', 'DAR & Coverage', { report_id: REPORT }, DET)).toBe(`/dashboard/reports/beyond-12-hours/${REPORT}/edit`)
  })
  it('falls back to the Beyond 12 list for a missing or malformed id, never to the DAR portal and never into a URL', () => {
    expect(supervisorNotificationHref('beyond_12_initial_overdue_filer', 'DAR & Coverage', {}, DET)).toBe('/dashboard/reports/beyond-12-hours')
    expect(supervisorNotificationHref('beyond_12_initial_overdue_filer', 'DAR & Coverage', null, DET)).toBe('/dashboard/reports/beyond-12-hours')
    expect(supervisorNotificationHref('beyond_12_initial_overdue_filer', 'DAR & Coverage', { report_id: '../../x' }, DET)).toBe('/dashboard/reports/beyond-12-hours')
  })
})

describe('daily summary and getting-started links', () => {
  // Catches: the summary falling through to no link, or the getting-started notice landing on the wrong first step.
  it('opens the portal home, post setup when there are no posts, else daily reports', () => {
    expect(supervisorNotificationHref('portal.daily_summary', 'Deployment', {}, null)).toBe('/dashboard/supervisors-portal')
    expect(supervisorNotificationHref('dar.getting_started', null, { has_posts: false }, 'd1')).toBe('/dashboard/supervisors-portal/daily-reports/post-setup?det=d1')
    expect(supervisorNotificationHref('dar.getting_started', null, { has_posts: true }, 'd1')).toBe('/dashboard/supervisors-portal/daily-reports?det=d1')
  })
})
