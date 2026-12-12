import { describe, it, expect } from 'vitest'
import { DIGEST_KEYS, EMAIL_CONTROL_META, getEmailControlMeta } from '@/lib/notifications/email-controls-meta'

describe('email-controls-meta', () => {
  it('keys every entry as "source:key" and exposes the 17 digests', () => {
    const digests = Object.entries(EMAIL_CONTROL_META).filter(([, v]) => v.isDigest)
    expect(digests.map(([k]) => k).sort()).toEqual([
      'admin:cron.health_digest',
      'admin:ddo.overdue_digest',
      'admin:deployment.onduty_missing_guard_code_digest',
      'admin:detachment.data_completeness_digest',
      'admin:document.expiry_digest',
      'admin:document.medical_digest',
      'admin:guard.fatigue_alert',
      'admin:manhour.idof_hours_drift_digest',
      'admin:movement.ao_training_gap_digest',
      'admin:post_inspections.shift_digest',
      'admin:sa_payroll.period_digest',
      'admin:website.leads_digest',
      'supervisor:doc201.expired_backlog_digest',
      'supervisor:document.clinic_month',
      'supervisor:document.expiry_digest',
      'supervisor:guard.fatigue_digest',
      'supervisor:post_inspections.shift_digest',
    ])
  })
  it('only the website leads digest carries a timestamp lastSentKey', () => {
    expect(getEmailControlMeta('admin', 'website.leads_digest')?.lastSentKey).toBe('website_leads.last_digest_at')
    expect(getEmailControlMeta('admin', 'manhour.idof_hours_drift_digest')?.lastSentKey).toBeUndefined()
    expect(getEmailControlMeta('admin', 'detachment.data_completeness_digest')?.lastSentKey).toBeUndefined()
  })
  it('every entry has a non-empty description + schedule', () => {
    for (const [, v] of Object.entries(EMAIL_CONTROL_META)) {
      expect(v.description.length).toBeGreaterThan(0)
      expect(v.schedule.length).toBeGreaterThan(0)
    }
  })
  it('getEmailControlMeta returns undefined for unknown kinds', () => {
    expect(getEmailControlMeta('personal', 'movement_acknowledged')).toBeUndefined()
  })
  it('DIGEST_KEYS contains exactly the 17 composite digest keys', () => {
    // The last four were rollups by behaviour but untagged, so the Settings
    // "Digests" view hid them — an admin re-enabling the digests one at a time
    // from that view would never have found them.
    expect([...DIGEST_KEYS].sort()).toEqual([
      'admin:cron.health_digest',
      'admin:ddo.overdue_digest',
      'admin:deployment.onduty_missing_guard_code_digest',
      'admin:detachment.data_completeness_digest',
      'admin:document.expiry_digest',
      'admin:document.medical_digest',
      'admin:guard.fatigue_alert',
      'admin:manhour.idof_hours_drift_digest',
      'admin:movement.ao_training_gap_digest',
      'admin:post_inspections.shift_digest',
      'admin:sa_payroll.period_digest',
      'admin:website.leads_digest',
      'supervisor:doc201.expired_backlog_digest',
      'supervisor:document.clinic_month',
      'supervisor:document.expiry_digest',
      'supervisor:guard.fatigue_digest',
      'supervisor:post_inspections.shift_digest',
    ])
  })
})
