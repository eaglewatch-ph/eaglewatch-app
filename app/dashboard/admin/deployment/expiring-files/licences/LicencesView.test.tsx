import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { licenceRow, noDateRow, TODAY } from '@/lib/doc201/__tests__/licence-rows-fixture'

// The admin Licences tab: the 201 Files gate runs BEFORE the service-role client exists; the No licence date window reads the no-date
// function and carries its own total; in every other window the badge count rides along and its failure never fails the page.
// The commander read is its own seam (lib/doc201/detachment-commanders.test.ts): these tests are about the list, scope and exports.
vi.mock('@/lib/doc201/detachment-commanders', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/detachment-commanders')>()), withDetachmentCommanders: async (_a: unknown, rows: unknown[]) => rows }))
const h = vi.hoisted(() => ({ access: vi.fn(), rpc: vi.fn(), makeAdmin: vi.fn(), tableProps: null as any }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/access')>()), getAdminAccess: h.access }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.makeAdmin(); return { rpc: h.rpc } } }))
vi.mock('./LicencesTable', () => ({ default: (p: any) => { h.tableProps = p; return <div data-testid="table">{p.rows.map((r: any) => r.fullName).join('|')}</div> } }))

import LicencesView from './LicencesView'

const ADMIN = { isAdmin: true, isSuperAdmin: false, isDepartmentManager: false, classifications: ['hr'], restrictions: new Set<string>() }
const toRpc = (r: ReturnType<typeof licenceRow>, total: number) => ({
  employee_id: r.employeeId, full_name: r.fullName, guard_code: r.guardCode, status: r.status, detachment_id: r.detachmentId,
  detachment_name: r.detachmentName, licence_expiry_date: r.licenceExpiryDate,
  renewal_in_review: r.renewalInReview, submission_marker_missing: r.submissionMarkerMissing, hard_copy_state: r.hardCopyState,
  last_notice_at: r.lastNoticeAt, total_count: total,
})
const show = async (sp: Record<string, string | undefined> = {}) => render((await LicencesView({ sp, today: TODAY })) as React.ReactElement)
const fns = () => h.rpc.mock.calls.map((c) => c[0])

beforeEach(() => {
  vi.resetAllMocks()
  h.tableProps = null
  h.access.mockResolvedValue(ADMIN)
  h.rpc.mockImplementation(async (fn: string, a: { p_limit: number }) => {
    const rows = fn === 'doc201_licence_no_date_rows' ? [noDateRow(7), noDateRow(8)] : [licenceRow(1)]
    return { data: rows.slice(0, a.p_limit).map((r) => toRpc(r, rows.length)), error: null }
  })
})
afterEach(cleanup)

describe('LicencesView', () => {
  it('no access (or a non-admin): the refusal text, no service-role client, no read', async () => {
    h.access.mockResolvedValue(null)
    await show({ window: 'nodate' })
    h.access.mockResolvedValue({ ...ADMIN, isAdmin: false })
    await show({ window: 'nodate' })
    expect(screen.getAllByText('You do not have access to the licence list.')).toHaveLength(2)
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })

  it('a calendar window: the list from the due-rows function, then the no-date count (all guards, p_all) handed to the table', async () => {
    await show({ window: 'expired' })
    expect(fns()).toEqual(['doc201_licence_due_rows', 'doc201_licence_no_date_rows'])
    expect(h.rpc.mock.calls[1][1]).toMatchObject({ p_all: true, p_limit: 1, p_search: null })
    expect(h.tableProps.noDateCount).toBe(2)
  })

  it('the no-date window: reads only the no-date function, no badge call, the table gets the no-date params', async () => {
    await show({ window: 'nodate' })
    expect(fns()).toEqual(['doc201_licence_no_date_rows'])
    expect(h.tableProps.params).toMatchObject({ noDate: true, sort: 'name:asc' })
    expect(h.tableProps.noDateCount).toBeNull()
    expect(screen.getByTestId('table').textContent).toBe('Guard, Test 7|Guard, Test 8')
  })

  it('a failing badge read does not fail the page; the list read still fails closed', async () => {
    h.rpc.mockImplementation(async (fn: string, a: { p_limit: number }) => (
      fn === 'doc201_licence_no_date_rows' ? { data: null, error: { message: 'x' } } : { data: [toRpc(licenceRow(1), 1)].slice(0, a.p_limit), error: null }
    ))
    await show({})
    expect(h.tableProps.noDateCount).toBeNull()
    await expect(LicencesView({ sp: { window: 'nodate' }, today: TODAY })).rejects.toThrow('doc201_licence_no_date_rows failed')
  })
})
