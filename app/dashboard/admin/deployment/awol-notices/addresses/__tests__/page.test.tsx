import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Addresses page reads every open case (session client), then the mailing addresses (service role, strict). The page is a server
// component, so it is rendered to static markup; the client is a probe that always says "0 guards with open cases".
const reads = vi.hoisted(() => ({ cases: { data: [] as unknown[] | null, error: null as unknown, status: 200 }, pii: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    // The client itself must not be thenable (it is awaited); only the query chain is.
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'is', 'order', 'limit']) q[m] = () => q
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve(reads.cases).then(ok, bad)
    return { from: () => q }
  },
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: (...a: unknown[]) => reads.pii(...a) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../AddressesClient', () => ({
  default: ({ rows }: { rows: unknown[] }) => <div data-testid="client" data-rows={rows.length}>0 guards with open cases</div>,
}))
vi.mock('../AddressImportPanel', () => ({ default: () => <div data-testid="import" /> }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())
const oneCase = { id: 'c1', employee_id: 'e1', confirmed_at: null, current_notice_sequence: 0, last_duty_date: '2026-09-30', employees: { full_name: 'Guard One', guard_code: 'G1' }, detachments: { name: 'Alpha' }, awol_notices: [] }

describe('AWOL Addresses page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reads.cases = { data: [oneCase], error: null, status: 200 }
    reads.pii.mockReset().mockResolvedValue(new Map())
  })

  it('a failed cases read says "Couldn\'t load the guards with open cases" with Retry, never "0 guards with open cases"', async () => {
    // A read error printed as an empty report tells the officer no guard has an open case, so no address needs fixing.
    reads.cases = { data: null, error: { message: 'boom' }, status: 500 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with open cases')
    expect(html).toContain('Retry')
    expect(html).not.toContain('0 guards with open cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol/addresses] cases', expect.anything())
  })

  it('a failed address read is the same alert in place of the report, not the generic error page', async () => {
    // loadEmployeePii throws on a failed chunk; an unhandled throw replaced the whole page, and a "blank" address for everyone would mislead.
    reads.pii.mockRejectedValue(new Error('chunk failed'))
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with open cases')
    expect(html).not.toContain('data-testid="client"')
  })

  it('with every read healthy the report and the import panel show', async () => {
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-testid="import"')
    expect(html).not.toContain('Couldn&#x27;t')
  })
})
