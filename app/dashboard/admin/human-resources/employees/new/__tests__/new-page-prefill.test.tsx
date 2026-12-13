// @vitest-environment jsdom
// Create Employee page, opened from a website application. While the application read has failed the form must be withheld (its fields are
// uncontrolled, so anything typed would be lost when Retry re-reads the page); once the read succeeds the form renders with the application defaults.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, screen } from '@testing-library/react'

vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  getAuthUser: vi.fn(async () => ({ id: 'u-admin' })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isAdmin: true })),
  canEditSection: () => true,
}))
vi.mock('@/lib/option-lists/load', () => ({
  loadOptionListOrEmpty: vi.fn(async () => ({ options: [], perms: { canAdd: false, canManage: false }, degraded: false })),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0 }))
vi.mock('@/lib/awol/rehire-flag', () => ({ loadRehireFlags: vi.fn(async () => new Map()) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => () => undefined }))
vi.mock('@/app/dashboard/admin/human-resources/employees/actions', () => ({ createEmployee: vi.fn() }))
vi.mock('@/app/dashboard/admin/human-resources/employees/account-picker-read', () => ({
  readAccountPicker: vi.fn(async () => ({ profiles: [], linkedRows: [], failed: false })),
  availableAccounts: () => [],
}))

const formProps = vi.fn()
vi.mock('@/app/dashboard/admin/human-resources/employees/new/EmployeeForm', () => ({
  default: (p: Record<string, unknown>) => { formProps(p); return p.withheld ? null : <div data-testid="form" /> },
}))

const APP_ID = '3f2b8c1e-5d4a-4b6f-9a7e-1c2d3e4f5a6b'
const APPLICATION = {
  id: APP_ID, full_name: 'Synthetic Applicant', mobile: '09170000000',
  position: 'Security Guard', license_no: 'LIC-TEST-1', experience: null,
}
let applicationResult: { data: unknown; error: unknown }

// One chainable builder; every read resolves by table.
function builder(table: string) {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'neq', 'order', 'eq', 'ilike', 'limit']) c[m] = () => c
  c.maybeSingle = () => c
  c.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    const result = table === 'website_applications' ? applicationResult : { data: [], error: null }
    return Promise.resolve(result).then(resolve, reject)
  }
  return c
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: (t: string) => builder(t) })) }))

import NewEmployeePage from '@/app/dashboard/admin/human-resources/employees/new/page'

describe('Create Employee page prefill from a website application', () => {
  beforeEach(() => {
    formProps.mockClear()
    applicationResult = { data: null, error: null }
  })
  afterEach(() => cleanup())

  // Failure: dropping the guard leaves the form editable while the application read has failed, so details typed into it are lost on Retry.
  it('a failed application read shows the retry alert and no form; the next successful read renders the form with the application defaults', async () => {
    applicationResult = { data: null, error: { message: 'boom' } }
    render(await NewEmployeePage({ searchParams: Promise.resolve({ from_application: APP_ID }) }))
    expect(screen.getByText(/Couldn't load the application details/)).toBeTruthy()
    expect(screen.queryByTestId('form')).toBeNull()
    expect(formProps.mock.calls[0][0]).toMatchObject({ withheld: true })
    cleanup()

    applicationResult = { data: APPLICATION, error: null }
    render(await NewEmployeePage({ searchParams: Promise.resolve({ from_application: APP_ID }) }))
    expect(screen.queryByText(/Couldn't load the application details/)).toBeNull()
    expect(screen.getByTestId('form')).toBeTruthy()
    expect(formProps.mock.lastCall?.[0]).toMatchObject({
      withheld: false,
      fromApplicationId: APP_ID,
      defaultValues: { first_name: 'Synthetic', middle_name: '', last_name: 'Applicant', suffix: '', contact_number: '09170000000', position: 'Security Guard' },
    })
  })

  // Failure caught (R4-F1): a hand-edited or truncated link made PostgREST reject the uuid, which read as a failed application and offered a
  // Retry that can never succeed; the plain form is the right page.
  it('treats a malformed from_application as no application: plain form, no alert, no read', async () => {
    applicationResult = { data: null, error: { message: 'invalid input syntax for type uuid' } }
    render(await NewEmployeePage({ searchParams: Promise.resolve({ from_application: 'abc' }) }))
    expect(screen.queryByText(/Couldn't load the application details/)).toBeNull()
    expect(screen.getByTestId('form')).toBeTruthy()
    expect(formProps.mock.calls[0][0]).toMatchObject({ withheld: false, fromApplicationId: undefined, defaultValues: undefined })
  })
})
