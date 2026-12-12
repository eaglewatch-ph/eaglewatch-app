import { describe, it, expect, vi, beforeEach } from 'vitest'

// The History Log page redirects legacy links (?tab=, ?waiting=1) and otherwise renders the shared ledger.
const redirect = vi.fn((href: string) => { throw new Error(`REDIRECT ${href}`) })
vi.mock('next/navigation', () => ({ redirect: (href: string) => redirect(href) }))
vi.mock('../(hub)/(ledger)/LedgerHeader', () => ({ LedgerHeader: () => null }))
vi.mock('../(hub)/(ledger)/HistorySection', () => ({ HistorySection: () => null }))
// The pages gate first (covered by ledger-gate.test.tsx); here the gate is allowed.
vi.mock('../(hub)/(ledger)/ledger-gate', () => ({ requireLedgerAccess: async () => {} }))

import IdofHistoryPage from '../(hub)/(ledger)/page'
import IdofWaitingOnAccountingPage from '../(hub)/(ledger)/waiting-on-accounting/page'

beforeEach(() => { redirect.mockClear() })
const run = (params: Record<string, string | string[] | undefined>) => IdofHistoryPage({ searchParams: Promise.resolve(params) })

describe('History Log legacy ?waiting=1 link', () => {
  const TAB = '/dashboard/admin/clients/idof/waiting-on-accounting'
  it('redirects to the Waiting on Accounting tab, keeping every other param (repeated keys too)', async () => {
    await expect(run({ waiting: '1', flagged: '1', client: ['a', 'b'], page: '2' })).rejects.toThrow(/^REDIRECT /)
    const target = new URL(redirect.mock.calls[0][0], 'http://x')
    expect(target.pathname).toBe(TAB)
    expect(target.searchParams.has('waiting')).toBe(false)
    expect(target.searchParams.get('flagged')).toBe('1')
    expect(target.searchParams.getAll('client')).toEqual(['a', 'b'])
    expect(target.searchParams.get('page')).toBe('2')
  })
  it('a bare ?waiting=1 redirects to the bare tab path', async () => {
    await expect(run({ waiting: '1' })).rejects.toThrow(`REDIRECT ${TAB}`)
  })
  it('does not redirect without waiting=1 (waiting=0 and no param both render the log)', async () => {
    await run({})
    await run({ waiting: '0' })
    expect(redirect).not.toHaveBeenCalled()
  })
  it('the legacy ?tab= redirects still work', async () => {
    await expect(run({ tab: 'yearly', year: '2026' })).rejects.toThrow('REDIRECT /dashboard/admin/clients/idof/yearly?year=2026')
  })
})

describe('Waiting on Accounting tab page', () => {
  it('renders the shared ledger with the waiting filter on (no redirect)', async () => {
    const el: any = await IdofWaitingOnAccountingPage({ searchParams: Promise.resolve({ flagged: '1' }) })
    const section = el.props.children.find((c: any) => c?.props && 'waitingOnly' in c.props)
    expect(section.props.waitingOnly).toBe(true)
    expect(section.props.params).toEqual({ flagged: '1' })
    expect(redirect).not.toHaveBeenCalled()
  })
})
