// The Signed DMCs due card must never read "All signed" off a scope it cannot see: the scope rpc answers {} for every admin-tier viewer, so a login that is
// both admin-tier and SA (previewEmployeeId null, viewerIsAdmin true) gets the not-available text. The REAL fetcher runs; only the clients are stubs.
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

vi.mock('server-only', () => ({}))
const rpc = vi.fn(async () => ({ data: [], error: null, status: 200 }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}), hasAdminClient: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-30' }))

import SignedDmcDueCard from '../SignedDmcDueCard'

const ctx = (sa: Record<string, unknown>) => ({ role: 'sa', viewerUserId: 'u1', employeeId: 'e1', previewEmployeeId: null, sa }) as unknown as RoleHomeContext

describe('SignedDmcDueCard', () => {
  it('an admin-tier viewer on their own SA home gets the not-available text, never "All signed" (catches a zero read off the empty admin scope)', async () => {
    render(await SignedDmcDueCard({ ctx: ctx({ viewerIsAdmin: true, viewerIsSa: true }) }))
    expect(screen.getByText(/this is not a zero/)).toBeTruthy()
    expect(screen.queryByText(/All signed/)).toBeNull()
    expect(rpc).not.toHaveBeenCalled()
  })

  it('a plain SA with an empty write scope still reads as a real zero', async () => {
    render(await SignedDmcDueCard({ ctx: ctx({ viewerIsAdmin: false, viewerIsSa: true }) }))
    expect(screen.getByText(/All signed/)).toBeTruthy()
  })
})
