import { describe, it, expect } from 'vitest'
import { planAudience } from '@/lib/notifications/audience'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

describe('planAudience PR3 targets', () => {
  it('routes assignee into contextual', () => {
    const plan = planAudience([{ t: 'assignee' }] as AudienceTarget[])
    expect(plan.contextual).toContain('assignee')
    expect(plan.retain).toBe(false)
  })

  it('collects external emails, deduped + lowercased', () => {
    const plan = planAudience([
      { t: 'owner' },
      { t: 'external_emails', emails: ['A@x.ph', 'a@x.ph', 'b@y.ph'] },
    ] as AudienceTarget[])
    expect(plan.externalEmails).toEqual(['a@x.ph', 'b@y.ph'])
    expect(plan.roles).toEqual(['super_admin'])
  })

  it('returns empty externalEmails when target absent', () => {
    expect(planAudience([{ t: 'owner' }]).externalEmails).toEqual([])
  })
})
