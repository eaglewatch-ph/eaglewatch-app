import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failures caught: (1) a failed read built the roster from a short pool with no warning; (2) an SA whose detachment has no area was
// counted in the header but dropped from the table (the Supervisors page files such a site under Luzon).
const fail = { table: '' }
const data: Record<string, unknown[]> = {}
const builder = (table: string) => {
  const b: Record<string, unknown> = { __table: table }
  for (const m of ['select', 'eq', 'neq', 'not', 'ilike', 'in', 'order']) b[m] = () => b
  b.then = (resolve: (r: unknown) => unknown) => resolve({ data: data[table] ?? [], error: fail.table === table ? { code: '57014' } : null })
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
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
vi.mock('@/components/nav/BackLink', () => ({ BackLink: () => null }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('@/components/status/EmployeeStatusPill', () => ({ default: () => null }))
vi.mock('@/components/PhoneNumber', () => ({ PhoneNumber: () => null }))
vi.mock('../../supervisors/RosterFilterBar', () => ({ default: () => null }))
vi.mock('../../supervisors/SupervisorsToolbar', () => ({ default: () => null }))
vi.mock('../../supervisors/SupervisorColumnToggles', () => ({ default: () => null }))
vi.mock('../../PermanentOutBookmarkNotice', () => ({ default: () => null }))
vi.mock('../SaRowActions', () => ({ default: () => null }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  fail.table = ''
  data.detachments = [{ id: 'd1', name: 'Alpha Store', city: 'Manila', area: null, contact_number: null, address_1: null, address_2: null, uniform_type: null, duty_ds_start: null }]
  data.detachment_supervisors = [{
    detachment_id: 'd1', employee_id: 'e1', position: 'Security Assistant',
    employees: { full_name: 'Pgtap Sa One', guard_code: 'G1', employee_type: 'sa', status: 'active', is_non_confirming: false, license_expiry_date: null, awol_notice_sequence: null },
  }]
})

describe('Security Assistants page', () => {
  it('a failed read shows the load-failed panel, not a roster built from a short pool', async () => {
    fail.table = 'employee_training_entries'
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Pgtap Sa One')
  })

  it('an SA on a detachment with no area is shown (under Luzon) and the header count matches the rows', async () => {
    const html = await render()
    expect(html).toContain('Pgtap Sa One')
    expect(html).toContain('LUZON')
    expect(html).toContain('1 security assistant')
  })
})
