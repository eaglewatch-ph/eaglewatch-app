import { describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ eqs: [] as unknown[][] }))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1', email: 'pat+synthetic@example.invalid' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: (...args: unknown[]) => { m.eqs.push(args); return { maybeSingle: async () => ({ data: null, error: null }) } } }) }),
  }),
}))
vi.mock('../SignOutButton', () => ({ default: () => null }))
vi.mock('../CheckAgain', () => ({ default: () => null }))
vi.mock('@/components/offline/GuideOfflineSeeder', () => ({ default: () => null }))

import PendingPage from '../page'

describe('/pending own row', () => {
  // Catches: the server-side read picking a row by anything but the session, showing someone else's sign-up answers.
  it("reads by the session's own id only", async () => {
    await PendingPage()
    expect(m.eqs).toEqual([['id', 'user-1']])
  })
})
