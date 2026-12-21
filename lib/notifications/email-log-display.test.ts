import { describe, it, expect } from 'vitest'
import {
  resolveEmailLogLabel,
  resolveEmailLogResourceHref,
  isTestSend,
  emailLogReasonLabel,
  SOURCE_LABELS,
  EMAIL_KIND_LABELS,
} from './email-log-display'

describe('resolveEmailLogLabel', () => {
  it('prefers the notification-registry label when present', () => {
    expect(resolveEmailLogLabel({ source: 'personal', kind: 'request_approved', registryLabel: 'Request Approved' }))
      .toBe('Request Approved')
  })
  it('falls back to the email-kind label for non-registry kinds', () => {
    expect(resolveEmailLogLabel({ source: 'share', kind: 'ci.share_link', registryLabel: null }))
      .toBe('CI Share Link')
  })
  it('falls back to the source label when the kind is unmapped', () => {
    expect(resolveEmailLogLabel({ source: 'website', kind: 'website.something_new', registryLabel: null }))
      .toBe('Website')
  })
  it('uses the source label when there is no kind', () => {
    expect(resolveEmailLogLabel({ source: 'incident', kind: null })).toBe('Critical Incident')
  })
  it('returns an em-dash when nothing is known', () => {
    expect(resolveEmailLogLabel({ source: null, kind: null })).toBe('—')
  })
  it('returns the raw kind only when neither label nor source resolves', () => {
    expect(resolveEmailLogLabel({ source: null, kind: 'mystery.kind', registryLabel: null })).toBe('mystery.kind')
  })
})

describe('resolveEmailLogResourceHref', () => {
  it('links a critical incident to its detail page', () => {
    expect(resolveEmailLogResourceHref('sa_critical_incident', 'abc-123'))
      .toBe('/dashboard/reports/securityassistant/critical-incident/abc-123')
  })
  it('links an employee to its profile', () => {
    expect(resolveEmailLogResourceHref('employees', 'emp-9'))
      .toBe('/dashboard/admin/human-resources/employees/emp-9')
  })
  it('links a guard movement to its detail page', () => {
    expect(resolveEmailLogResourceHref('guard_movement', 'mv-7'))
      .toBe('/dashboard/admin/deployment/guard-movement/mv-7')
  })
  it('returns null for a label-only resource type', () => {
    expect(resolveEmailLogResourceHref('detachment_ddo', 'ddo-1')).toBeNull()
  })
  it('returns null when the type or id is missing', () => {
    expect(resolveEmailLogResourceHref('employees', null)).toBeNull()
    expect(resolveEmailLogResourceHref(null, 'x')).toBeNull()
  })
})

describe('isTestSend', () => {
  it('is true when source is test', () => {
    expect(isTestSend('test', 'notification.test_copy')).toBe(true)
  })
  it('is true for the incident test copy', () => {
    expect(isTestSend('incident', 'incident.test_copy')).toBe(true)
  })
  it('is true for a delivery-test kind', () => {
    expect(isTestSend('ddo', 'ddo.delivery_test')).toBe(true)
  })
  it('is true for the batch test-copy-all kind', () => {
    expect(isTestSend('test', 'notification.test_copy_all')).toBe(true)
  })
  it('is false for a real send', () => {
    expect(isTestSend('incident', 'incident.report')).toBe(false)
    expect(isTestSend('personal', null)).toBe(false)
  })
})

describe('emailLogReasonLabel', () => {
  // Catches: an admin seeing the raw word given_up on a row the retry schedule gave up on
  it('reads the give-up trace as a sentence, not the logged word', () => {
    expect(emailLogReasonLabel('given_up')).toBe('Given up after 5 tries')
    expect(emailLogReasonLabel('daily_reserve')).toBe('Held — daily limit')
    expect(emailLogReasonLabel('paused')).toBe('paused')
  })
})

describe('SOURCE_LABELS', () => {
  it('covers the new buckets', () => {
    expect(SOURCE_LABELS.website).toBe('Website')
    expect(SOURCE_LABELS.share).toBe('Share Link')
  })
})

describe('EMAIL_KIND_LABELS', () => {
  it('maps the key email-only kinds to clean labels (guards against typos)', () => {
    expect(EMAIL_KIND_LABELS['ddo.delivery']).toBe('DDO Document')
    expect(EMAIL_KIND_LABELS['ddo.delivery_test']).toBe('DDO Delivery Test')
    expect(EMAIL_KIND_LABELS['training.invite']).toBe('Training Invite')
    expect(EMAIL_KIND_LABELS['incident.test_copy']).toBe('Critical Incident (Test)')
    expect(EMAIL_KIND_LABELS['notification.test_copy_all']).toBe('Test Copy (All)')
  })

  it('flags the discipline nudge test copy as a test send with its own label', () => {
    expect(isTestSend('test', 'discipline.nudge.test_copy')).toBe(true)
    expect(EMAIL_KIND_LABELS['discipline.nudge.test_copy']).toBe('Discipline Nudge (Test)')
  })
})
