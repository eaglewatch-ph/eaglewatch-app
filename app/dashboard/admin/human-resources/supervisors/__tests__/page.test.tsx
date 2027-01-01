import { fireEvent, render as mount, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a licence / screening read that could not load was ignored, so every one of those cells showed "—" as if nothing was on
// file; (2) the heading counted an assignment at a terminated detachment, which the table never shows; (3) a roster that could not load took
// the whole page down, the other three tabs with it; (4) choosing a role while a name search was still loading dropped the search; (5) the heading
// counted people and assignments the chosen role had removed from the table.
const fail = { table: '' }
const data: Record<string, unknown[]> = {}
const commanders = new Map<string, { employee_id: string; position: string }[]>()
const { replace } = vi.hoisted(() => ({ replace: vi.fn() }))
const builder = (table: string) => {
  const b: Record<string, unknown> = { __table: table }
  for (const m of ['select', 'eq', 'neq', 'not', 'ilike', 'in', 'order']) b[m] = () => b
  b.then = (resolve: (r: unknown) => unknown) =>
    resolve(fail.table === table ? { data: null, count: null, error: { code: '57014' } } : { data: data[table] ?? [], count: 0, error: null })
  return b
}
// The site rows (with their phone) are served by the server's client fake.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      if (t === 'detachments') throw new Error('unexpected read of detachments on the login client')
      return builder(t)
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (t: string) => {
      if (t !== 'detachments') throw new Error(`unexpected server read of ${t}`)
      return builder(t)
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: async (build: () => { __table: string }) => {
    const t = build().__table
    if (fail.table === t) throw new Error('read failed')
    return data[t] ?? []
  },
}))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectAllInChunks: async () => [] }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => {} }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/lib/allowance/tiers', () => ({ loadActiveTiers: async () => [] }))
vi.mock('@/lib/allowance/support-rates-server', () => ({ loadSupportRates: async () => ({}) }))
vi.mock('@/lib/allowance/pool-scope-loader', () => ({
  loadPoolScope: async () => ({ scope: { rosterAssignment: () => null }, storedByKey: new Map(), supervisorRows: commanders }),
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: () => {}, replace }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))
vi.mock('@/components/PhoneNumber', () => ({ PhoneNumber: () => null }))
// Stands in for the search box: the same URL writer, and the navigation it starts never lands.
vi.mock('../RosterFilterBar', async () => {
  const { useUrlParams } = await import('@/lib/use-url-params')
  return {
    default: function PendingSearch() {
      const { writeParams } = useUrlParams()
      return <button type="button" onClick={() => writeParams((sp) => sp.set('q', 'Pgtap'))}>Pending name search</button>
    },
  }
})
vi.mock('../SupervisorsToolbar', () => ({ default: () => null }))
vi.mock('../PromotionsTab', () => ({ default: () => <p>Promotions tab body</p> }))
vi.mock('../PermanentOutTab', () => ({ default: () => null }))
vi.mock('../allowance/AllowanceTab', () => ({ default: () => null }))
vi.mock('../../PermanentOutBookmarkNotice', () => ({ default: () => null }))

import Page from '../page'

const render = async (params: Record<string, string> = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))

const assignment = (employeeId: string, detachmentId: string, name: string, position = 'Detachment Commander') => ({
  detachment_id: detachmentId, employee_id: employeeId, position,
  employees: { full_name: name, guard_code: 'G0', employee_type: 'supervisor', status: 'active', is_non_confirming: false, license_expiry_date: null, awol_notice_sequence: null },
})

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fail.table = ''
  commanders.clear()
  replace.mockClear()
  data.detachments = [{ id: 'd1', name: 'Alpha Store', city: 'Manila', area: 'NCR', contact_number: null, address_1: null, address_2: null, uniform_type: null, duty_ds_start: null }]
  data.detachment_supervisors = [assignment('e1', 'd1', 'Pgtap Sup One')]
})

describe('Supervisors page', () => {
  it('licence / screening records that could not load show the alert, not a roster of empty cells', async () => {
    fail.table = 'supervisor_profiles'
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Pgtap Sup One')
  })

  it('the heading leaves out an assignment at a detachment that is not in the list (terminated)', async () => {
    data.detachment_supervisors = [assignment('e1', 'd1', 'Pgtap Sup One'), assignment('e2', 'd-terminated', 'Pgtap Sup Two')]
    const html = await render()
    expect(html).toContain('Pgtap Sup One')
    expect(html).toContain('1 supervisor · 1 assignment')
  })

  it('the heading counts only the assignments behind the rows the chosen role leaves', async () => {
    const store = (data.detachments as Record<string, unknown>[])[0]
    data.detachments = [store, { ...store, id: 'd2', name: 'Bravo Store' }]
    // One commander over both stores makes them one cluster, so the support person is one row with two assignments.
    for (const id of ['d1', 'd2']) commanders.set(id, [{ employee_id: 'e1', position: 'Detachment Commander' }])
    data.detachment_supervisors = [
      assignment('e1', 'd1', 'Pgtap Sup One'), assignment('e1', 'd2', 'Pgtap Sup One'),
      assignment('e2', 'd1', 'Pgtap Sup Two', 'Safety Marshal'), assignment('e2', 'd2', 'Pgtap Sup Two', 'Safety Marshal'),
    ]
    const html = await render({ kind: 'support' })
    expect(html).not.toContain('Pgtap Sup One')
    expect(html).toContain('1 supervisor · 2 assignments')
  })

  it('choosing a role while a name search is still loading keeps the search', async () => {
    mount(await Page({ searchParams: Promise.resolve({}) }))
    fireEvent.click(screen.getByText('Pending name search'))
    fireEvent.click(screen.getByText('Support'))
    const next = new URL(replace.mock.lastCall![0] as string, 'http://localhost').searchParams
    expect(Object.fromEntries(next)).toEqual({ q: 'Pgtap', kind: 'support' })
  })

  it('a roster that could not load leaves the other tabs working', async () => {
    fail.table = 'detachments'
    const html = await render({ view: 'promotions' })
    expect(html).toContain('Promotions tab body')
  })
})
