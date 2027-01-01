import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier: the accessibility-report detail and edit pages
// decide "admin" with isAdminRole, not with the 'admin' role injected at write time. A
// department_manager-only / super_admin-only viewer (NO 'admin' role) keeps Edit/Delete on
// someone else's report and may open its edit form; a non-tier role who did not submit it does not.

let viewerRoles: string[] = []
/** What the accessibility_reports read returns: the report, a clean "no such row" (null), a read error, or the status-0 transport failure (no data, no error). */
let reportRead: 'found' | 'missing' | 'error' | 'transport' = 'found'
const report = {
  id: '11111111-1111-4111-8111-111111111111', employee_id: 'e-1', submitted_by: 'u-other', submitted_at: '2026-10-05T00:00:00Z',
  contact_number: null, civil_status: null, address_line_1: null, address_line_2: null, city: null,
  mode_of_transportation: null, travel_time_to_detachment: null, travel_time_home: null,
  children_visit_frequency: null, spouse_visit_frequency: null, had_changes: false, changed_fields: null,
}

vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => ({})),
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => {
      const failed = table === 'accessibility_reports' && reportRead === 'error'
      const data =
        failed ? null
        : table === 'accessibility_reports' ? (reportRead === 'missing' ? null : report)
        : table === 'profiles' ? { id: 'u-other', email: 'o@example.com', roles: viewerRoles, status: 'active' }
        : table === 'employees' ? { id: 'e-1', full_name: 'Guard One', guard_code: 'G1' }
        : null
      const result = { data: table === 'accessibility_reports' && reportRead === 'transport' ? null : data, error: failed ? { message: 'boom' } : null, status: table === 'accessibility_reports' && reportRead === 'transport' ? 0 : 200 }
      const chain: any = new Proxy({}, {
        get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain),
      })
      return chain
    },
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const chain: any = new Proxy({}, {
      get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res({ data: { id: 'u-other', email: 'o@example.com' }, error: null, status: 200 }) : () => chain),
    })
    return { from: () => chain }
  },
}))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/option-lists/load', () => ({
  loadOptionListOrEmpty: vi.fn(async () => ({ options: [], perms: {}, degraded: false })),
}))
vi.mock('@/app/dashboard/admin/deployment/accessibility/[id]/DeleteReportForm', () => ({
  default: function DeleteReportForm() { return null },
}))
vi.mock('@/app/dashboard/admin/deployment/accessibility/[id]/edit/EditAccessibilityForm', () => ({
  default: function EditAccessibilityForm() { return null },
}))

import DetailPage from '../page'
import EditPage from '../edit/page'

function findByName(node: ReactNode, name: string): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = findByName(n, name); if (f) return f }
    return null
  }
  const el = node as ReactElement<Record<string, ReactNode>>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === name) return el
  // Every prop, not just children: the page hands its actions to PageHeading through `secondary`.
  for (const v of Object.values(el.props ?? {})) { const f = findByName(v, name); if (f) return f }
  return null
}

const idParams = { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) }

beforeEach(() => { viewerRoles = []; reportRead = 'found' })

describe('accessibility report detail — Edit / Delete follow the admin tier', () => {
  async function hasDelete(roles: string[]) {
    viewerRoles = roles
    const tree = (await DetailPage(idParams)) as ReactElement
    return findByName(tree, 'DeleteReportForm') !== null
  }

  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) can delete someone else\'s report', async (role) => {
    expect(await hasDelete([role])).toBe(true)
  })

  it.each([['supervisor'], ['sa']])('%s who did not submit it cannot', async (role) => {
    expect(await hasDelete([role])).toBe(false)
  })
})

describe('accessibility report edit — non-submitters are bounced unless in the admin tier', () => {
  it.each([['department_manager'], ['super_admin']])('%s-only (no admin role) opens the edit form', async (role) => {
    viewerRoles = [role]
    const tree = (await EditPage(idParams)) as ReactElement
    expect(findByName(tree, 'EditAccessibilityForm')).not.toBeNull()
  })

  it.each([['supervisor'], ['sa']])('%s who did not submit it is redirected to the detail page', async (role) => {
    viewerRoles = [role]
    await expect(EditPage(idParams)).rejects.toThrow('redirect /dashboard/admin/deployment/accessibility/11111111-1111-4111-8111-111111111111')
  })
})

// Failure caught: a report whose read failed was shown as "page not found" (a false "does not exist"); only a clean no-row is a 404.
describe.each([['detail', DetailPage], ['edit', EditPage]] as const)('accessibility report %s — a failed read is not a 404', (_name, Page) => {
  it('a read error shows the load-failed alert (with Retry), not notFound', async () => {
    reportRead = 'error'
    const tree = (await Page(idParams)) as ReactElement
    expect(findByName(tree, 'LoadFailedAlert')).not.toBeNull()
  })

  // Failure caught: a { status: 0, data: null, error: null } transport failure fell through to notFound().
  it('a status-0 response with no data shows the load-failed alert, not notFound', async () => {
    reportRead = 'transport'
    const tree = (await Page(idParams)) as ReactElement
    expect(findByName(tree, 'LoadFailedAlert')).not.toBeNull()
  })

  // Failure caught: a malformed id made Postgres reject the read, so the page offered a Retry that could never work.
  it('a malformed id is a 404 before any read', async () => {
    await expect(Page({ params: Promise.resolve({ id: 'rep-1' }) })).rejects.toThrow('notFound')
  })

  it('a clean missing row still 404s', async () => {
    reportRead = 'missing'
    await expect(Page(idParams)).rejects.toThrow('notFound')
  })
})
