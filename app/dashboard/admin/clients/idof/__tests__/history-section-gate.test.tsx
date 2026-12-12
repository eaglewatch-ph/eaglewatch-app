import { describe, it, expect, vi, beforeEach } from 'vitest'

// HistorySection reads the ledger with the service-role client, so it gates
// itself (defence in depth) instead of trusting only (ledger)/layout.tsx.
const can: Record<string, boolean> = { clients: true, 'reports-admin': true }
let isAdmin = true
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isAdmin }),
  canViewSection: (_a: unknown, key: string) => can[key],
  canEditSection: () => true,
  canEditSettings: () => true,
}))
const redirect = vi.fn((href: string) => { throw new Error(`REDIRECT ${href}`) })
vi.mock('next/navigation', () => ({ redirect: (href: string) => redirect(href) }))

const loadIdofHistory = vi.fn(async () => ({ rows: [{ id: 'r1' }], count: 1 }))
vi.mock('@/lib/idof/history-query', () => ({ loadIdofHistory: (...a: unknown[]) => (loadIdofHistory as any)(...a) }))
vi.mock('@/lib/idof/yearly-query', () => ({ loadIdofYears: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-10' }))
const emptyQuery: any = { select: () => emptyQuery, order: () => emptyQuery, in: () => emptyQuery, limit: async () => ({ data: [] }), then: (r: any) => r({ data: [] }) }
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => emptyQuery }) }))
vi.mock('../HistoryFilters', () => ({ HistoryFilters: () => null }))
vi.mock('../HistoryTableClient', () => ({ HistoryTableClient: () => null }))

import { HistorySection } from '../(hub)/(ledger)/HistorySection'

beforeEach(() => {
  redirect.mockClear(); loadIdofHistory.mockClear()
  can.clients = true; can['reports-admin'] = true; isAdmin = true
})

describe.each([[false], [true]])('HistorySection (waitingOnly=%s) page gate', (waitingOnly) => {
  it('a reports-admin-only admin (no Clients) is steered away and no ledger row is read', async () => {
    can.clients = false
    await expect(HistorySection({ params: {}, waitingOnly })).rejects.toThrow('REDIRECT /dashboard/admin/clients/idof/augmentation')
    expect(loadIdofHistory).not.toHaveBeenCalled()
  })

  it('an admin with no hub tab at all is bounced to /dashboard, nothing read', async () => {
    can.clients = false; can['reports-admin'] = false
    await expect(HistorySection({ params: {}, waitingOnly })).rejects.toThrow(/^REDIRECT \/dashboard$/)
    expect(loadIdofHistory).not.toHaveBeenCalled()
  })

  it('a non-admin session is denied even if the section check passes', async () => {
    isAdmin = false
    await expect(HistorySection({ params: {}, waitingOnly })).rejects.toThrow(/^REDIRECT \/dashboard$/)
    expect(loadIdofHistory).not.toHaveBeenCalled()
  })

  it('a Clients viewer gets rows', async () => {
    const el: any = await HistorySection({ params: {}, waitingOnly })
    expect(redirect).not.toHaveBeenCalled()
    expect(loadIdofHistory).toHaveBeenCalledTimes(1)
    expect(el).toBeTruthy()
  })
})
