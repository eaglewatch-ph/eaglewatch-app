import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// A failed settings / already-filed / recently-filed read used to render the page as if it had worked: default thresholds,
// already-charged dates listed again, an empty "Recently filed". Each must now say it could not load (with Retry) under the heading.

type Reply = { data: unknown; error: { message: string } | null; status?: number }
const m = vi.hoisted(() => ({
  replies: {} as Record<string, Reply>,
}))

const OK = { data: [], error: null }
const fail = (): Reply => ({ data: null, error: { message: 'boom' } })
// A dropped connection can resolve as { data: null, error: null, status: 0 }: not an empty result.
const neverReached = (): Reply => ({ data: null, error: null, status: 0 })

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/arrival-soundoffs/compliance',
}))
vi.mock('@/lib/deployment-soundoff/enabled', () => ({ isArrivalSoundoffGloballyEnabled: () => true }))
vi.mock('@/lib/deployment-soundoff/compliance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/deployment-soundoff/compliance')>()),
  getArrivalComplianceForWindow: async () => [],
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
// Any chain of query-builder calls on a table resolves to that table's reply.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: unknown = new Proxy(() => undefined, {
        get: (_t, prop) => (prop === 'then'
          ? (res: (v: unknown) => unknown) => res(m.replies[table] ?? OK)
          : () => chain),
      })
      return chain
    },
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0, getRequestTodayPHT: () => '2026-12-11' }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))

import ArrivalCompliancePage from '../page'

describe('Arrival compliance page when a read fails', () => {
  beforeEach(() => {
    cleanup()
    m.replies = {}
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it.each([
    ['the thresholds (app_settings)', 'app_settings'],
    ['the already-filed dates', 'arrival_discipline_escalation_dates'],
    ['the recently-filed cases', 'arrival_discipline_escalations'],
  ])('a failed read of %s shows the load-failed alert, not empty tables', async (_label, table) => {
    m.replies[table] = fail()
    render(await ArrivalCompliancePage())
    expect(screen.getByRole('heading', { level: 1, name: 'Arrival compliance' })).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the arrival compliance figures/)
    expect(screen.queryByText(/No guard has enough unfiled missed arrivals/)).toBeNull()
  })

  it.each([
    ['the thresholds (app_settings)', 'app_settings'],
    ['the already-filed dates', 'arrival_discipline_escalation_dates'],
    ['the recently-filed cases', 'arrival_discipline_escalations'],
  ])('a reply that never reached the server for %s shows the load-failed alert, not empty tables', async (_label, table) => {
    m.replies[table] = neverReached()
    render(await ArrivalCompliancePage())
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the arrival compliance figures/)
    expect(screen.queryByText(/No guard has enough unfiled missed arrivals/)).toBeNull()
  })

  it('shows the tables when every read works', async () => {
    render(await ArrivalCompliancePage())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('heading', { level: 2, name: /^Late too often/ })).toBeTruthy()
    // an empty list reads as "no unfiled misses", so it does not contradict a Recently filed row for a guard just charged
    expect(screen.getAllByText(/No guard has enough unfiled missed arrivals/).length).toBeGreaterThan(0)
  })
})
