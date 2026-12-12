import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/accessibility/resolve', () => ({ fetchMultiAccountLinks: vi.fn(async () => new Map()) }))

import { belowComplianceThreshold, accessibilityComplianceRule } from '../accessibility-compliance'

describe('belowComplianceThreshold', () => {
  it('flags under the minimum', () => { expect(belowComplianceThreshold(78, 80)).toBe(true) })
  it('passes at/over the minimum', () => { expect(belowComplianceThreshold(80, 80)).toBe(false) })
})

// The population excludes the admin TIER, not just the injected 'admin' bit: a department_manager-only and a
// super_admin-only profile (never accessibility-checked) must not drag the compliance rate down.
describe('accessibilityComplianceRule population', () => {
  const NOW_ISO = new Date().toISOString()
  const run = async (profiles: Array<{ id: string; roles: string[]; last_accessibility_at: string | null }>) => {
    const supabase = { from: () => ({ select: () => ({ eq: async () => ({ data: profiles, error: null }) }) }) }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return accessibilityComplianceRule.compute({ supabase } as any)
  }

  it.each([[['department_manager']], [['super_admin']], [['admin']]])(
    'excludes a %j-only profile that has never filed: the rate stays 100%%',
    async (roles) => {
      const res = await run([
        { id: 'tier', roles, last_accessibility_at: null },
        { id: 'guard', roles: ['guard'], last_accessibility_at: NOW_ISO },
      ])
      expect(res.count).toBe(0)
      expect(res.subtitle).toContain('100%')
    },
  )

  it('counts an overdue guard against the rate', async () => {
    const res = await run([{ id: 'guard', roles: ['guard'], last_accessibility_at: null }])
    expect(res.subtitle).toContain('0%')
  })
})
