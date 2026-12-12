// countOverdueAccessibility (nav badge) excludes the admin TIER (admin |
// super_admin | department_manager), which is exempt from the accessibility gate.
// A department_manager-only / super_admin-only profile (no injected 'admin' role)
// must be excluded; a guard / supervisor must still be counted.
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Prof = { id: string; roles: string[]; last_accessibility_at: string | null }
let profiles: Prof[] = []

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: async () => ({ data: profiles, error: null }) }) }),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/accessibility/resolve', () => ({ fetchMultiAccountLinks: async () => new Map() }))
vi.mock('@/lib/post-proposals/read', () => ({ countSubmittedProposals: vi.fn() }))

import { countOverdueAccessibility } from '../extra-counts'

const p = (id: string, roles: string[]): Prof => ({ id, roles, last_accessibility_at: null })

beforeEach(() => {
  profiles = [
    p('u-dm', ['department_manager']),
    p('u-super', ['super_admin']),
    p('u-admin', ['admin']),
    p('u-guard', ['guard']),
    p('u-sup', ['supervisor']),
  ]
})

describe('countOverdueAccessibility admin-tier exclusion', () => {
  it('counts only the non-tier accounts (guard + supervisor), not DM-only / Super-only', async () => {
    expect(await countOverdueAccessibility()).toBe(2)
  })
})
