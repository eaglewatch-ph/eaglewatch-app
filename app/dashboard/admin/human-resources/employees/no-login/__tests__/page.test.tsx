import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { NextRequest } from 'next/server'

const { section, training, employees, invites, redirect } = vi.hoisted(() => ({
  section: vi.fn(), training: vi.fn(), employees: vi.fn(), invites: vi.fn(),
  redirect: vi.fn((to: string) => { throw new Error(`redirect:${to}`) }),
}))
vi.mock('next/navigation', () => ({
  redirect, usePathname: () => '/x', useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: section, requireSectionEdit: training }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: () => employees() }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => invites() }) }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/app/dashboard/admin/training/dashboard/bulk-invite-actions', () => ({ sendBulkTrainingInvites: vi.fn() }))

import NoLoginPage from '../page'
import { GET } from '../export/route'
import { loadNoLogin } from '../data'

/** A query that records its filters, applying the two status exclusions and returning one page. */
function query(rows: { status: string; employee_type?: string }[]) {
  const out: { status: string; employee_type?: string }[][] = [rows]
  const q: any = {
    select: () => q, in: () => q, order: () => q,
    neq: (c: 'employee_type', v: string) => { out[0] = out[0].filter((r) => r[c] !== v); return q },
    not: (_c: string, _op: string, list: string) => {
      const banned = list.slice(1, -1).split(',')
      out[0] = out[0].filter((r) => !banned.includes(r.status))
      return q
    },
    range: async () => ({ data: out[0], error: null, status: 200 }),
  }
  return q
}
const person = (id: string, over: Record<string, unknown> = {}) => ({
  id, full_name: `Sample ${id}`, guard_code: id, status: 'on_duty', employee_type: 'guard', position: null,
  is_placeholder: false, detachment_id: null, user_id: null, linked_user_ids: null, detachments: null, ...over,
})

beforeEach(() => {
  section.mockReset().mockResolvedValue({ isAdmin: true })
  training.mockReset().mockResolvedValue({ ok: true, access: { isAdmin: true } })
  employees.mockReset().mockImplementation(() => query([
    person('null'), person('empty', { linked_user_ids: [] }), person('holes', { linked_user_ids: [null] }),
    person('extra', { linked_user_ids: ['login-2'] }), person('primary', { user_id: 'login-1' }),
    person('gone', { status: 'resigned' }), person('office', { status: 'office_staff' }),
  ]))
  invites.mockReset().mockImplementation(() => query([]))
})

describe('Employees with no login: who is listed', () => {
  // The failures caught: a person with only an additional login is invited again; `{NULL}` hides a person; a departed or office record is listed.
  it('lists only current employees with neither a primary nor an additional login', async () => {
    const { rows, currentTotal } = await loadNoLogin()
    expect(rows.map((r) => r.id)).toEqual(['empty', 'holes', 'null'])
    expect(currentTotal).toBe(5)
  })

  // The failure caught: head office hired through the HR form (type office, status New) is counted, exported and invited as a guard.
  it('leaves out office employees whatever their status says', async () => {
    employees.mockImplementation(() => query([person('field'), person('hq', { employee_type: 'office', status: 'new_guard' })]))
    const { rows, currentTotal } = await loadNoLogin()
    expect(rows.map((r) => r.id)).toEqual(['field'])
    expect(currentTotal).toBe(1)
  })
})

describe('Employees with no login: a hand-edited address', () => {
  // The failure caught: a repeated filter (?status=a&status=b) arrives as a list and the whole page errors.
  it('takes the first value of a repeated filter, as the export does', async () => {
    render(await NoLoginPage({ searchParams: Promise.resolve({ q: ['empty', 'holes'] }) }))
    expect(screen.getAllByText('Sample empty').length).toBeGreaterThan(0)
    expect(screen.queryByText('Sample holes')).toBeNull()
  })
})

describe('Employees with no login: who gets data', () => {
  const page = () => NoLoginPage({ searchParams: Promise.resolve({}) })
  const csv = () => GET(new NextRequest('http://localhost/x?q=empty'))

  // The failure caught: names and e-mail addresses reach a viewer without the HR section, or a non-admin, through the page or the export.
  it.each([
    ['without the HR section', () => section.mockRejectedValue(new Error('redirect:/dashboard'))],
    ['who is not an admin', () => section.mockResolvedValue({ isAdmin: false })],
  ])('gives nothing to a viewer %s', async (_who, arrange) => {
    arrange()
    await expect(page()).rejects.toThrow('redirect:/dashboard')
    await expect(csv()).rejects.toThrow('redirect:/dashboard')
    expect(section).toHaveBeenCalledWith('human-resources')
    expect(employees).not.toHaveBeenCalled()
  })

  // The failure caught: the download ignores the page's filters.
  it('exports the filtered list', async () => {
    const lines = (await (await csv()).text()).split('\r\n')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain('Sample empty')
  })

  // The failure caught: a viewer who the send action would refuse is shown a button that can only fail.
  it.each([
    ['with Training edit', { ok: true, access: { isAdmin: true } }, true],
    ['without Training edit', { ok: false, error: 'Read-only access for your classification' }, false],
  ])('offers invites only to a viewer %s', async (_who, answer, offered) => {
    training.mockResolvedValue(answer)
    render(await page())
    expect(screen.queryByRole('button', { name: 'Send invites' }) !== null).toBe(offered)
    expect(screen.queryAllByRole('checkbox').length > 0).toBe(offered)
    expect(screen.getAllByText('Sample null').length).toBeGreaterThan(0)
  })
})
