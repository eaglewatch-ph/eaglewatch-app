import { render as mount, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a failed read built the roster from a short pool with no warning; (2) an SA whose detachment has no area was
// counted in the header but dropped from the table (the Supervisors page files such a site under Luzon); (3) contact details that did not
// come back took the whole page to the error page; (4) a person covering two cities got a card per city, or lost a city; (5) the row menu
// the two rosters share dropped the "SA: " line of the copied text; (6) the phone card listed a site number without saying which city's.
const fail = { table: '' }
const data: Record<string, unknown[]> = {}
const builder = (table: string) => {
  const b: Record<string, unknown> = { __table: table }
  for (const m of ['select', 'eq', 'neq', 'not', 'ilike', 'in', 'order']) b[m] = () => b
  b.then = (resolve: (r: unknown) => unknown) => resolve({ data: data[table] ?? [], error: fail.table === table ? { code: '57014' } : null })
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
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: async () => {
    if (fail.table === 'contact details') throw new Error('read failed')
    return new Map([['e1', { contact_number: '0900-000-0001' }]])
  },
}))
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => '/dashboard/admin/human-resources/security-assistants',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))
vi.mock('@/components/PhoneNumber', () => ({ PhoneNumber: () => null }))
vi.mock('../../supervisors/RosterFilterBar', () => ({ default: () => null }))
vi.mock('../../supervisors/SupervisorsToolbar', () => ({ default: () => null }))
vi.mock('../../PermanentOutBookmarkNotice', () => ({ default: () => null }))

import Page from '../page'

const page = () => Page({ searchParams: Promise.resolve({}) })
const render = async () => renderToStaticMarkup(await page())

const site = (id: string, name: string, city: string, area: string | null) =>
  ({ id, name, city, area, contact_number: null, address_1: null, address_2: null, uniform_type: null, duty_ds_start: null })
const assignment = (detachmentId: string) => ({
  detachment_id: detachmentId, employee_id: 'e1', position: 'Security Assistant',
  employees: { full_name: 'Pgtap Sa One', guard_code: 'G1', employee_type: 'sa', status: 'active', is_non_confirming: false, license_expiry_date: null, awol_notice_sequence: null },
})

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fail.table = ''
  data.detachments = [site('d1', 'Alpha Store', 'Manila', null)]
  data.detachment_supervisors = [assignment('d1')]
})

describe('Security Assistants page', () => {
  it('a failed read shows the load-failed panel, not a roster built from a short pool', async () => {
    fail.table = 'employee_training_entries'
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Pgtap Sa One')
  })

  it('contact details that do not come back show the load-failed alert, not the route error page', async () => {
    fail.table = 'contact details'
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Pgtap Sa One')
  })

  it('an SA on a detachment with no area is shown (under Luzon) and the header count matches the rows', async () => {
    const html = await render()
    expect(html).toContain('Pgtap Sa One')
    expect(html).toContain('>Luzon<')
    expect(html).toContain('1 security assistant')
  })

  it('a person covering two cities in one region is one phone card naming both cities, and whose site number is whose', async () => {
    data.detachments = [site('d1', 'Alpha Store', 'Manila', 'NCR'), { ...site('d2', 'Bravo Store', 'Pasig', 'NCR'), contact_number: '0900-000-0002' }]
    data.detachment_supervisors = [assignment('d1'), assignment('d2')]
    mount(await page())
    const cards = screen.getAllByRole('button', { name: 'Details' })
    expect(cards).toHaveLength(1)
    const card = cards[0].closest('.bg-card')!
    expect(card.textContent).toContain('Manila')
    expect(card.textContent).toContain('Pasig')
    await userEvent.setup().click(cards[0])
    const number = within(card as HTMLElement).getByText('0900-000-0002')
    expect(number.closest('dd')!.previousElementSibling!.textContent).toBe('Site contacts, Pasig')
  })

  it('the copied detachment details keep the "SA: " line', async () => {
    mount(await page())
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    await user.click(screen.getAllByRole('button', { name: 'Action ··· for Pgtap Sa One' })[0])
    await user.click(await screen.findByRole('menuitem', { name: 'Copy detachment details' }))
    expect(writeText.mock.lastCall?.[0].split('\n')).toContain('SA: Pgtap Sa One - 0900-000-0001')
  })
})
