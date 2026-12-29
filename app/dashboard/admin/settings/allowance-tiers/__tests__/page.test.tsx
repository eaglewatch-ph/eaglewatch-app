import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The support rates are read through the real server helper (only the DB client is faked), so a read that does not come back
// reaches the page the way it does in production.
const h = vi.hoisted(() => ({
  rates: { data: [] as { key: string; value: string }[] | null, error: null as unknown },
  tiers: [] as Record<string, unknown>[],
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: () => Promise.resolve(h.rates) }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/dashboard/fetch-keyset-rows', () => ({ fetchKeysetRows: async () => ({ rows: h.tiers }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSettings: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ saveTierVersion: vi.fn(), saveSupportRates: vi.fn() }))

import Page from '../page'

const tier = (version: number, effective_from: string, effective_to: string | null) =>
  ({ version, effective_from, effective_to, threshold: 5, amount: 1000, per_guard_addl: 100 })

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.rates = { data: [], error: null }
  h.tiers = [tier(1, '2026-01-01', null)]
})
afterEach(() => cleanup())

describe('Allowance tiers page', () => {
  // The failure caught: a read that did not load drew both rate boxes empty, and pressing Save rates then deleted both house rates.
  it('a support-rates read that did not load shows the alert and nothing to save', async () => {
    h.rates = { data: null, error: { code: '57014', message: 'timeout' } }
    render(await Page())
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the support role rates")
    expect(screen.queryByRole('button', { name: 'Save rates' })).not.toBeInTheDocument()
  })

  // The failure caught: a version that starts later was called current, and the one in use today sat in the history as over.
  it('a version that starts after today is not called in use; the earlier one is', async () => {
    h.tiers = [tier(3, '2027-03-01', null), tier(2, '2026-01-01', '2027-03-01')]
    render(await Page())
    expect(screen.getByRole('heading', { name: /Version 3/ })).toHaveTextContent('Starts later')
    expect(screen.getByRole('button', { name: /Version 2/ })).toHaveTextContent('In use')
  })
})
