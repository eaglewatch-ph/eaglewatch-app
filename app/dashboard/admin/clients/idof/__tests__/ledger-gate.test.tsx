import { describe, it, expect, vi, beforeEach } from 'vitest'

// Everything under (hub)/(ledger)/ that reads the ledger with the service-role
// client must gate itself: Next renders the page, the layout and each sibling
// server component concurrently, so the layout's gate alone stops nothing.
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

const loadIdofKpis = vi.fn(async () => ({
  total: 1, permanent: 1, temporary: 0, historical: 0, flagged: 0, missingPaperTrail: 0, pendingApproval: 0,
}))
vi.mock('@/lib/idof/kpi', () => ({ loadIdofKpis: () => loadIdofKpis() }))
const getExtraEmails = vi.fn(async () => '')
vi.mock('@/lib/idof/accounting-settings', () => ({ getIdofAccountingExtraEmailsRaw: () => getExtraEmails() }))
const createAdminClient = vi.fn(() => ({}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => createAdminClient() }))
const loadIdofYears = vi.fn(async () => [2026])
const loadYearEntries = vi.fn(async () => [])
vi.mock('@/lib/idof/yearly-query', () => ({ loadIdofYears: () => loadIdofYears(), loadYearEntries: () => loadYearEntries() }))
vi.mock('@/lib/idof/history-query', () => ({ loadIdofHistory: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-10' }))
vi.mock('../AccountingRecipientsEditor', () => ({ AccountingRecipientsEditor: () => null }))
vi.mock('../Card', () => ({ Card: () => null }))
vi.mock('../PostsMismatchCard', () => ({ PostsMismatchCard: () => null, PostsMismatchCardSkeleton: () => null }))
vi.mock('../YearlySummaryClient', () => ({ YearlySummaryClient: () => null }))
vi.mock('../HistoryFilters', () => ({ HistoryFilters: () => null }))
vi.mock('../HistoryTableClient', () => ({ HistoryTableClient: () => null }))

import { requireLedgerAccess } from '../(hub)/(ledger)/ledger-gate'
import { LedgerHeader } from '../(hub)/(ledger)/LedgerHeader'
import IdofYearlyPage from '../(hub)/(ledger)/yearly/page'
import IdofHistoryPage from '../(hub)/(ledger)/page'
import IdofWaitingOnAccountingPage from '../(hub)/(ledger)/waiting-on-accounting/page'

const NO_PARAMS = Promise.resolve({})
const noServiceRoleRead = () => {
  expect(loadIdofKpis).not.toHaveBeenCalled()
  expect(getExtraEmails).not.toHaveBeenCalled()
  expect(createAdminClient).not.toHaveBeenCalled()
  expect(loadIdofYears).not.toHaveBeenCalled()
  expect(loadYearEntries).not.toHaveBeenCalled()
}

// YearlyContent is not exported: it is the second child of the page's fragment.
// Take the element while access is allowed, then run it under the test's access
// state, so the page's own gate cannot mask a missing gate in YearlyContent.
async function yearlyContent() {
  const saved = { clients: can.clients, reports: can['reports-admin'], isAdmin }
  can.clients = true; can['reports-admin'] = true; isAdmin = true
  const page: any = await IdofYearlyPage({ searchParams: NO_PARAMS })
  can.clients = saved.clients; can['reports-admin'] = saved.reports; isAdmin = saved.isAdmin
  vi.clearAllMocks()
  const content = page.props.children[1]
  return content.type(content.props)
}

const entries: [string, () => Promise<unknown>][] = [
  ['requireLedgerAccess', () => requireLedgerAccess()],
  ['LedgerHeader', () => LedgerHeader()],
  ['YearlyContent', () => yearlyContent()],
  ['yearly page', () => IdofYearlyPage({ searchParams: NO_PARAMS })],
  ['History Log page', () => IdofHistoryPage({ searchParams: NO_PARAMS })],
  ['Waiting on Accounting page', () => IdofWaitingOnAccountingPage({ searchParams: NO_PARAMS })],
]

beforeEach(() => {
  vi.clearAllMocks()
  can.clients = true; can['reports-admin'] = true; isAdmin = true
})

describe.each(entries)('%s gate', (_name, run) => {
  it('a reports-admin-only admin (no Clients) is steered to Augmentation and no service-role read starts', async () => {
    can.clients = false
    await expect(run()).rejects.toThrow(/^REDIRECT \/dashboard\/admin\/clients\/idof\/augmentation$/)
    noServiceRoleRead()
  })

  it('an admin with no hub tab at all is bounced to /dashboard, nothing read', async () => {
    can.clients = false; can['reports-admin'] = false
    await expect(run()).rejects.toThrow(/^REDIRECT \/dashboard$/)
    noServiceRoleRead()
  })

  it('a non-admin session is denied even if the section check passes', async () => {
    isAdmin = false
    await expect(run()).rejects.toThrow(/^REDIRECT \/dashboard$/)
    noServiceRoleRead()
  })

  it('a Clients viewer is allowed through', async () => {
    await expect(run()).resolves.not.toThrow()
    expect(redirect).not.toHaveBeenCalled()
  })
})

describe('allowed viewers get data', () => {
  it('LedgerHeader loads the KPIs and the recipients', async () => {
    await LedgerHeader()
    expect(loadIdofKpis).toHaveBeenCalledTimes(1)
    expect(getExtraEmails).toHaveBeenCalledTimes(1)
  })

  it('YearlyContent loads the years and entries', async () => {
    await yearlyContent()
    expect(loadIdofYears).toHaveBeenCalledTimes(1)
    expect(loadYearEntries).toHaveBeenCalledTimes(1)
  })
})
