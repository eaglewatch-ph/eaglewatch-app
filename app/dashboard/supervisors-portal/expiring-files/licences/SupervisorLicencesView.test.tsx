import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { licenceRow, TODAY, DET_A, DET_B } from '@/lib/doc201/__tests__/licence-rows-fixture'

// The portal Licences view (spec 5.6, review focus 2): scoped to the caller's roster scope, never every guard. A supervisor sees only their
// detachments; no scope is an empty state with no RPC call; an admin in the portal goes through resolveRosterScope and never gets all:true.
// The commander read is its own seam (lib/doc201/detachment-commanders.test.ts): these tests are about the list, scope and exports.
vi.mock('@/lib/doc201/detachment-commanders', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/detachment-commanders')>()), withDetachmentCommanders: async (_a: unknown, rows: unknown[]) => rows }))
const h = vi.hoisted(() => ({
  adminAccess: vi.fn(), access: vi.fn(), rpc: vi.fn(), makeAdmin: vi.fn(), rows: [] as any[], tableProps: null as any,
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: h.access }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: h.adminAccess }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.makeAdmin(); return { rpc: h.rpc } } }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/licences/LicencesTable', () => ({
  default: (p: any) => { h.tableProps = p; return <div data-testid="table">{p.rows.map((r: any) => r.fullName).join('|')}</div> },
}))

import SupervisorLicencesView from './SupervisorLicencesView'

const SUP_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const base = { userId: 'u', roles: [] as string[], employeeId: null, detachments: [], clients: [] }
const SUPERVISOR = { ...base, isAdmin: false, isSupervisor: true, detachmentIds: [DET_A], supervisors: [] }
const ADMIN = { ...base, isAdmin: true, isSupervisor: false, detachmentIds: [DET_A, DET_B], supervisors: [{ id: SUP_ID, fullName: 'Sup', employeeType: 'supervisor', detachmentIds: [DET_B] }] }

const toRpc = (r: ReturnType<typeof licenceRow>, total: number) => ({
  employee_id: r.employeeId, full_name: r.fullName, guard_code: r.guardCode, status: r.status, detachment_id: r.detachmentId,
  detachment_name: r.detachmentName, licence_expiry_date: r.licenceExpiryDate,
  renewal_in_review: r.renewalInReview, submission_marker_missing: r.submissionMarkerMissing, hard_copy_state: r.hardCopyState,
  last_notice_at: r.lastNoticeAt, total_count: total,
})
const show = async (sp: Record<string, string | undefined> = {}) => render((await SupervisorLicencesView({ sp, today: TODAY })) as React.ReactElement)
const scopeArgs = () => h.rpc.mock.calls.map((c) => c[1])

beforeEach(() => {
  vi.resetAllMocks()
  h.tableProps = null
  h.access.mockResolvedValue(SUPERVISOR)
  h.adminAccess.mockResolvedValue({ isSuperAdmin: false, isDepartmentManager: false, classifications: ['hr'], restrictions: new Set<string>() })
  h.rows = [licenceRow(1), licenceRow(2, { detachmentId: DET_B, detachmentName: 'Beta Site' })]
  // The SQL function's contract: p_scope narrows; NULL + p_all=false is nobody.
  h.rpc.mockImplementation(async (_f: string, a: { p_scope: string[] | null; p_all: boolean; p_limit: number; p_offset: number }) => {
    const visible = a.p_all ? h.rows : h.rows.filter((r) => (a.p_scope ?? []).includes(r.detachmentId))
    return { data: visible.slice(a.p_offset, a.p_offset + a.p_limit).map((r) => toRpc(r, visible.length)), error: null }
  })
})
afterEach(cleanup)

describe('SupervisorLicencesView scope', () => {
  it('a supervisor sees only the guards of their own detachments', async () => {
    await show()
    expect(scopeArgs()[0]).toMatchObject({ p_all: false, p_scope: [DET_A], p_today: TODAY })
    expect(screen.getByTestId('table').textContent).toBe('Guard, Test 1')
  })

  it('a supervisor with no detachment gets the empty state: the list is not read and no service-role client is built', async () => {
    h.access.mockResolvedValue({ ...SUPERVISOR, detachmentIds: [] })
    await show()
    expect(screen.getByText('Pick a detachment or supervisor')).toBeTruthy()
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.tableProps).toBeNull()
  })

  it('an admin who picked nothing gets the empty state, never every guard (no all:true, no read)', async () => {
    h.access.mockResolvedValue(ADMIN)
    await show()
    expect(screen.getByText('Pick a detachment or supervisor')).toBeTruthy()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('an admin reads only the detachment (or supervisor) the URL names, always all:false', async () => {
    h.access.mockResolvedValue(ADMIN)
    await show({ det: DET_B })
    await show({ sup: SUP_ID })
    // Each page is two reads now (the list and the No licence date badge): every one of them is scoped, none is all:true.
    expect(scopeArgs().map((a) => [a.p_all, a.p_scope])).toEqual(Array(4).fill([false, [DET_B]]))
  })

  it('a tampered ?det= outside the supervisor access is refused without a read', async () => {
    await show({ det: DET_B })
    expect(screen.getByText('Access denied')).toBeTruthy()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('an out-of-scope ?detachment= filter shows nothing and does not call the function', async () => {
    await show({ detachment: DET_B })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.tableProps.rows).toEqual([])
    expect(h.tableProps.total).toBe(0)
  })

  it('hands the table the portal bases, the scope params the downloads must carry, and the on-behalf renewal button', async () => {
    await show()
    expect(h.tableProps).toMatchObject({
      downloadBase: '/dashboard/supervisors-portal/expiring-files/licences',
      profileBase: '/dashboard/supervisors-portal/guards',
      fileRenewal: true,
    })
    expect([...h.tableProps.carryParams]).toEqual(['det', 'dets', 'sup', 'client', 'view'])
  })

  it('Notify now: shown to a supervisor and an edit-capable admin, hidden for a view-only admin; the table uses the portal actions', async () => {
    await show()
    expect(h.tableProps).toMatchObject({ scope: 'portal', canNotify: true })
    h.access.mockResolvedValue(ADMIN)
    await show({ det: DET_B })
    expect(h.tableProps.canNotify).toBe(true)
    h.adminAccess.mockResolvedValue({ isSuperAdmin: false, isDepartmentManager: false, classifications: ['hr'], restrictions: new Set(['hr:deployment:write']) })
    await show({ det: DET_B })
    expect(h.tableProps.canNotify).toBe(false)
  })

  it('links back to the other four views, carrying the scope', async () => {
    h.access.mockResolvedValue(ADMIN)
    await show({ det: DET_B })
    const hrefs = screen.getAllByRole('link').map((a) => a.getAttribute('href'))
    expect(hrefs).toContain(`/dashboard/supervisors-portal/expiring-files?det=${DET_B}&tab=expired`)
    expect(hrefs).toContain(`/dashboard/supervisors-portal/roster?det=${DET_B}`)
  })
})

describe('SupervisorLicencesView: window=nodate', () => {
  const NO_DATE = 'doc201_licence_no_date_rows'
  const fnCalls = () => h.rpc.mock.calls.map((c) => c[0])

  beforeEach(() => {
    h.rows = [
      licenceRow(1, { licenceExpiryDate: null }),
      licenceRow(2, { detachmentId: DET_B, detachmentName: 'Beta Site', licenceExpiryDate: null }),
    ]
  })

  it('a supervisor reads the no-date list for their roster scope only (p_all false), never every guard', async () => {
    await show({ window: 'nodate' })
    const list = h.rpc.mock.calls.find((c) => c[0] === NO_DATE)!
    expect(list[1]).toMatchObject({ p_all: false, p_scope: [DET_A], p_limit: 15, p_offset: 0 })
    expect(list[1]).not.toHaveProperty('p_today')
    expect(fnCalls()).not.toContain('doc201_licence_due_rows')
    expect(h.tableProps.params.noDate).toBe(true)
    expect(screen.getByTestId('table').textContent).toBe('Guard, Test 1')
    expect(scopeArgs().every((a) => a.p_all === false)).toBe(true)
  })

  it('the count badge is not read in the no-date window itself (the table labels with total)', async () => {
    await show({ window: 'nodate' })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.tableProps.noDateCount).toBeNull()
  })

  it('in the calendar windows the badge count is read for the same scope and handed to the table', async () => {
    await show({ window: 'expired' })
    expect(fnCalls()).toEqual(['doc201_licence_due_rows', NO_DATE])
    const badge = h.rpc.mock.calls[1][1]
    expect(badge).toMatchObject({ p_all: false, p_scope: [DET_A], p_limit: 1, p_search: null })
    expect(h.tableProps.noDateCount).toBe(1)
  })

  it('a failing badge read leaves the page up with no count (never an error, never 0)', async () => {
    h.rpc.mockImplementation(async (f: string, a: { p_scope: string[] | null; p_all: boolean; p_limit: number; p_offset: number }) => {
      if (f === NO_DATE) return { data: null, error: { message: 'x' } }
      return { data: h.rows.slice(0, a.p_limit).map((r) => toRpc(r, h.rows.length)), error: null }
    })
    await show({})
    expect(h.tableProps.noDateCount).toBeNull()
    expect(h.tableProps.rows.length).toBeGreaterThan(0)
  })

  it('no scope: no service-role client and no call at all (no list, no badge)', async () => {
    h.access.mockResolvedValue({ ...SUPERVISOR, detachmentIds: [] })
    await show({ window: 'nodate' })
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('an out-of-scope ?detachment= in the no-date window shows nothing and calls nothing', async () => {
    await show({ window: 'nodate', detachment: DET_B })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.tableProps.rows).toEqual([])
  })

  it('an admin in the portal gets only the detachment the URL names, with all:false', async () => {
    h.access.mockResolvedValue(ADMIN)
    await show({ window: 'nodate', det: DET_B })
    expect(scopeArgs().map((a) => [a.p_all, a.p_scope])).toEqual([[false, [DET_B]]])
  })
})
