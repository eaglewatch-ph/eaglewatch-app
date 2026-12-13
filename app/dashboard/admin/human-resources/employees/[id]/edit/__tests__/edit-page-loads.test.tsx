// @vitest-environment jsdom
// HR Edit Employee page reads. The page must (a) still show the CURRENT detachment's name (even a terminated one) after the read was
// narrowed from the full list to that one row, (b) start the employee-dependent reads as soon as the employee row arrives instead of
// queueing them behind the full account list, and (c) 404 on a missing employee without running those follow-up reads. (d) The
// "Last edited by" line under the heading reads the history only for an admin who may view Human Resources.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, waitFor, screen } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOTFOUND') } }))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  getAuthUser: vi.fn(async () => ({ id: 'u-admin' })),
}))
let hrViewer = false
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isAdmin: hrViewer })),
  canEditSection: () => true,
  canViewSection: () => hrViewer,
}))
const readEmployeeEditHistory = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, entries: [], nextCursor: null }))
vi.mock('@/lib/employees/edit-history', () => ({ readEmployeeEditHistory: (...a: unknown[]) => readEmployeeEditHistory(...a) }))
vi.mock('@/lib/option-lists/load', () => ({
  loadOptionListOrEmpty: vi.fn(async () => ({ options: [], perms: { canAdd: false, canManage: false }, degraded: false })),
}))
vi.mock('@/lib/page-titles', () => ({ employeeNameForTitle: vi.fn(async () => null) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => 0 }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/app/dashboard/admin/human-resources/employees/actions', () => ({
  updateEmployee: vi.fn(), deleteEmployee: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/human-resources/employees/[id]/DeleteButton', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/human-resources/employees/[id]/prior-employment/PriorEmploymentEditor', () => ({
  default: (): ReactNode => null,
}))
const listPriorEmployment = vi.fn(async (..._a: unknown[]) => [])
vi.mock('@/app/dashboard/admin/human-resources/employees/[id]/prior-employment/queries', () => ({
  listPriorEmployment: (...a: unknown[]) => listPriorEmployment(...a),
}))

const formProps = vi.fn()
vi.mock('@/app/dashboard/admin/human-resources/employees/new/EmployeeForm', () => ({
  default: (p: Record<string, unknown>) => { formProps(p); return <div data-testid="form" /> },
}))

const EMPLOYEE = {
  id: 'e-1', employee_type: 'guard', full_name: 'Test Guard',
  user_id: 'u-own', linked_user_ids: ['u-alias'], detachment_id: 'd-current',
}
const OTHER_DETACHMENTS = [
  { id: 'd-x', name: 'Other One', status: 'active' },
  { id: 'd-y', name: 'Other Two', status: 'active' },
]
// A terminated detachment. The mock honours .eq/.neq, so it comes back only if the page reads it by id and does not filter on status.
const CURRENT_DETACHMENT = { id: 'd-current', name: 'Closed Post', status: 'terminated' }

let employeeResult: { data: unknown; error: unknown }
let heldProfilesList: Promise<unknown> | null
// A read error for the full account list (profiles) or the linked-employees list: the page must say so, not show an empty picker.
let profilesListError: { message: string } | null
let linkedRowsError: { message: string } | null
const calls: string[] = []
const detachmentEq: Array<[string, unknown]> = []

// One chainable builder. Resolves by what was asked: by-id detachment, ordered profile list, linked-profile `.in`, linked rows, list reads.
function builder(table: string) {
  const state = { eq: [] as Array<[string, unknown]>, neq: [] as Array<[string, unknown]>, order: null as string | null, inCol: null as string | null, single: false }
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'or', 'is', 'not']) c[m] = () => c
  c.neq = (col: string, v: unknown) => { state.neq.push([col, v]); return c }
  c.eq = (col: string, v: unknown) => { state.eq.push([col, v]); if (table === 'detachments') detachmentEq.push([col, v]); return c }
  // The first .order is the caller's own (email); fetchAllRows then appends its id tiebreak and pages with .range().
  c.order = (col: string) => { state.order = state.order ?? col; return c }
  c.range = () => c
  c.in = (col: string) => { state.inCol = col; if (table === 'profiles') calls.push('profiles.in'); return c }
  c.maybeSingle = () => { state.single = true; return c }
  c.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) => {
    let result: Promise<unknown>
    if (table === 'detachments') {
      calls.push('detachments')
      const rows = [CURRENT_DETACHMENT, ...OTHER_DETACHMENTS].filter((r: Record<string, unknown>) =>
        state.eq.every(([col, v]) => r[col] === v) && state.neq.every(([col, v]) => r[col] !== v))
      result = Promise.resolve({ data: state.single ? (rows[0] ?? null) : rows, error: null })
    } else if (table === 'profiles' && state.order === 'email') {
      calls.push('profiles.list')
      result = heldProfilesList ?? Promise.resolve({ data: [], error: profilesListError })
    } else if (table === 'profiles') {
      result = Promise.resolve({ data: [{ id: 'u-own', email: 'own+synthetic@example.test', full_name: 'Own', last_seen_at: null }], error: null })
    } else {
      result = Promise.resolve({ data: [], error: table === 'employees' ? linkedRowsError : null })
    }
    return result.then(resolve, reject)
  }
  return c
}

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: (t: string) => builder(t) })) }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === 'employees') {
        const c: Record<string, unknown> = {}
        c.select = () => c
        c.eq = () => c
        c.maybeSingle = async () => employeeResult
        return c
      }
      calls.push(table)
      return builder(table)
    },
  }),
}))

import EditEmployeePage from '@/app/dashboard/admin/human-resources/employees/[id]/edit/page'

describe('HR Edit Employee page reads', () => {
  beforeEach(() => {
    formProps.mockClear(); listPriorEmployment.mockClear(); readEmployeeEditHistory.mockClear()
    hrViewer = false
    calls.length = 0; detachmentEq.length = 0
    heldProfilesList = null
    profilesListError = null
    linkedRowsError = null
    employeeResult = { data: EMPLOYEE, error: null }
  })
  afterEach(() => cleanup())

  it('the current detachment name still shows, including a terminated one', async () => {
    const ui = await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) })
    render(ui)
    // Narrowed to the one row by id (a terminated detachment is returned by id), never the whole list.
    expect(detachmentEq).toContainEqual(['id', 'd-current'])
    expect(formProps.mock.calls[0][0]).toMatchObject({ detachments: [CURRENT_DETACHMENT] })
  })

  it('linked-account details do not wait for the full account list', async () => {
    let release!: (v: unknown) => void
    heldProfilesList = new Promise((r) => { release = r })
    const page = EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) })
    try {
      // The full list is still held, yet the employee-dependent reads must already be running.
      await waitFor(() => expect(calls).toContain('profiles.in'))
      // The list read starts a tick later than the .in read (fetchAllRows awaits the page), still while it is held.
      await waitFor(() => expect(calls).toContain('profiles.list'))
      expect(listPriorEmployment).toHaveBeenCalledWith('e-1')
    } finally {
      release({ data: [], error: null })
    }
    render(await page)
    expect(formProps.mock.calls[0][0]).toMatchObject({ linkedMeta: [expect.objectContaining({ id: 'u-own' })] })
  })

  // Failure: a failed account read used to give an empty picker that looked like "no accounts to link"; a failed linked-employees read
  // would offer accounts that are already linked to someone else.
  it.each([
    ['the account list', () => { profilesListError = { message: 'boom' } }],
    ['the linked-employees list', () => { linkedRowsError = { message: 'boom' } }],
  ])('a failed read of %s tells the form the accounts failed to load, never a silent empty picker', async (_label, fail) => {
    fail()
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    render(await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) }))
    expect(formProps.mock.calls[0][0]).toMatchObject({ loadFailures: ['accounts'], profiles: [] })
    err.mockRestore()
  })

  it('a clean read passes no load failures', async () => {
    render(await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) }))
    expect(formProps.mock.calls[0][0]).toMatchObject({ loadFailures: [] })
  })

  it('a missing employee still 404s and runs no follow-up reads', async () => {
    employeeResult = { data: null, error: null }
    await expect(EditEmployeePage({ params: Promise.resolve({ id: 'nope' }) })).rejects.toThrow('NEXT_NOTFOUND')
    expect(calls).not.toContain('detachments')
    expect(calls).not.toContain('profiles.in')
    expect(calls).not.toContain('v_user_last_activity')
    expect(listPriorEmployment).not.toHaveBeenCalled()
  })

  // Failure (#3137): a viewer without Human Resources access hits the reader's throw (a broken Edit page) or sees who edited an employee.
  it('"Last edited by" shows the newest entry for an HR viewer, and a denied viewer gets no line and no history read', async () => {
    hrViewer = true
    readEmployeeEditHistory.mockResolvedValueOnce({
      ok: true,
      entries: [{ id: 9, op: 'update', changedAt: '2026-12-07T09:14:10.854+00:00', editor: 'Maria Santos · HR Officer', changes: [] }],
      nextCursor: null,
    })
    render(await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) }))
    expect(readEmployeeEditHistory).toHaveBeenCalledWith('e-1', { limit: 1 })
    expect(screen.getByText(/Maria Santos · HR Officer/).textContent).toContain('Dec 7, 2026, 5:14 PM')
    cleanup()

    hrViewer = false
    readEmployeeEditHistory.mockClear()
    render(await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) }))
    expect(readEmployeeEditHistory).not.toHaveBeenCalled()
    expect(screen.queryByText(/Last edited by/)).toBeNull()
  })

  it('a failed history read shows the error text and the page still renders', async () => {
    hrViewer = true
    readEmployeeEditHistory.mockRejectedValueOnce(new Error('boom'))
    render(await EditEmployeePage({ params: Promise.resolve({ id: 'e-1' }) }))
    expect(screen.getByText("Edit history couldn't be loaded")).toBeTruthy()
    expect(formProps).toHaveBeenCalled()
  })
})
