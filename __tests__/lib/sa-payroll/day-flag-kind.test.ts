import { describe, it, expect } from 'vitest'
import registry from '@/lib/notifications/__fixtures__/registry-audience.json'
import { KIND_AUDIENCE, KIND_LABELS, NOTIFICATION_KINDS, OPTIONAL_NOTIFICATIONS, type NotificationKind } from '@/lib/guard-requests/types'
import { audienceRolesFor, kindsForAudience } from '@/lib/notifications/kind-audience'

// The notification registry FAILS OPEN (a missing kind reads as enabled, in-app, empty audience), so an unregistered kind still
// delivers but silently loses its Settings switch and its audience. These assertions are the only thing that notices.
const KIND = 'sa_payroll.day_flagged' as NotificationKind

describe('sa_payroll.day_flagged is registered', () => {
  it('is a known kind with a label', () => {
    expect(NOTIFICATION_KINDS).toContain(KIND)
    expect(KIND_LABELS[KIND]).toMatch(/flagged/i)
  })
  it('its audience is exactly the SA', () => {
    expect(KIND_AUDIENCE[KIND]).toEqual(['sa'])
    expect(kindsForAudience(audienceRolesFor(['sa']))).toContain(KIND)
    expect(kindsForAudience(['admin'])).not.toContain(KIND)
    expect(kindsForAudience(['supervisor'])).not.toContain(KIND)
  })
  it('is optional (an SA may switch it off)', () => {
    expect(OPTIONAL_NOTIFICATIONS.has(KIND)).toBe(true)
  })
  it('has a personal registry audience row that targets the subject login', () => {
    const rows = (registry as { source: string; key: string; targets: string[] }[]).filter((r) => r.key === KIND)
    expect(rows).toEqual([{ source: 'personal', key: KIND, targets: ['subject_guard'] }])
  })
})
