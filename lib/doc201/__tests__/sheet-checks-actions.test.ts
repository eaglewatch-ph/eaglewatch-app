import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeFakeAdmin } from '@/app/dashboard/admin/deployment/expiring-files/import/__tests__/fake-admin'
import { COUNT_MIX } from '../../../scripts/sql-arms/20270412120000-doc201-tracker-undo-and-count.mjs'

const m = vi.hoisted(() => ({
  documentEdit: vi.fn(), sectionEdit: vi.fn(), rpc: vi.fn(), line: vi.fn(), audit: vi.fn(), revalidate: vi.fn(), admin: null as any,
}))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ canEditSection: vi.fn(), canViewSection: () => true, getAdminAccess: vi.fn() }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: m.documentEdit }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: m.sectionEdit }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: m.audit }))
vi.mock('@/lib/doc201/revalidate-pages', () => ({ revalidateDoc201CopyPages: m.revalidate }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => m.admin }))

import { acceptSheetDate, keepAppDate, loadSheetChecks } from '../sheet-checks-actions'

const accept = { checkId: 7, generation: '96000000-0000-4000-8000-000000000001', sheetExpiry: '2027-03-01' }

beforeEach(() => {
  vi.clearAllMocks()
  m.documentEdit.mockResolvedValue({ ok: true, userId: 'user-1' })
  m.sectionEdit.mockResolvedValue({ ok: true })
  m.line.mockResolvedValue({ data: { employee_id: 'emp-1', sheet_expiry: '2027-03-01', closed_at: null }, error: null })
  m.audit.mockResolvedValue(undefined)
  m.admin = { rpc: m.rpc, from: () => ({ select: () => ({ eq: () => ({ maybeSingle: m.line }) }) }) }
})

const shown = { checkId: 7, sheetExpiry: '2027-03-01', appExpiry: '2027-01-10' }

describe('settling a tracker sheet difference', () => {
  it('a caller without edit rights on the page is refused and nothing is called', async () => {
    m.sectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await acceptSheetDate(accept)).toEqual({ error: 'Read-only access for your classification' })
    expect(await keepAppDate(shown)).toEqual({ error: 'Read-only access for your classification' })
    expect(m.rpc).not.toHaveBeenCalled()
  })

  it('a stale answer says nothing was saved, with no audit entry', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'stale' }, error: null, status: 200 })
    const res = await acceptSheetDate(accept)
    expect(res).toEqual({ error: expect.stringContaining('changed in the app since the list was loaded, so nothing was saved') })
    expect(m.audit).not.toHaveBeenCalled()
    expect(m.revalidate).not.toHaveBeenCalled()
  })

  // The function writes the line's own date: unless it gets the date shown, a newer upload's date would be written unseen.
  it('a sheet date that moved since the list was shown is not written', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'sheet_moved' }, error: null, status: 200 })
    expect(await acceptSheetDate(accept)).toEqual({ error: expect.stringContaining('A newer upload changed the sheet date') })
    expect(m.rpc).toHaveBeenCalledWith('doc201_sheet_check_accept', expect.objectContaining({ p_expected_sheet_expiry: '2027-03-01' }))
    expect(m.audit).not.toHaveBeenCalled()
  })

  // With only the line id, an answer given about one date also covers a newer upload's date nobody saw.
  it('"the app is right" sends the two dates the person was shown', async () => {
    m.rpc.mockResolvedValue({ data: { status: 'ok' }, error: null, status: 200 })
    expect(await keepAppDate({ ...shown, appExpiry: null })).toEqual({ ok: true, data: null })
    expect(m.rpc).toHaveBeenCalledWith('doc201_sheet_check_keep_app', { p_check_id: 7, p_expected_sheet_expiry: '2027-03-01', p_expected_app_expiry: null, p_actor: 'user-1' })
  })
})

describe('the list', () => {
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id, employee_id: 'e1', document_type_id: `t${id}`, doc_key: 'nbi_clearance', reason: 'expiry_differs', sheet_expiry: '2027-03-01',
    app_expiry: '2027-01-10', decision: null, ...over,
  })
  const record = (id: number, over: Record<string, unknown> = {}) =>
    ({ employee_id: 'e1', document_type_id: `t${id}`, expiry_date: '2027-01-10', issue_date: null, generation: 'gen', ...over })

  async function load(lines: unknown[], records: unknown[], approved: unknown[] = []) {
    const tables: Record<string, unknown[]> = {
      doc201_sheet_checks: lines, employees: [{ id: 'e1', guard_code: 'G-1', full_name: 'Kilo, Alpha', status: 'deployed' }],
      employee_document_records: records, doc201_renewal_submissions: approved,
    }
    m.admin = makeFakeAdmin((table) => ({ data: tables[table] })).admin
    const res = await loadSheetChecks()
    if (!('ok' in res)) throw new Error(res.error)
    return res.data.items.sort((a, b) => a.id - b.id)
  }

  // The tab label counts in the database (#667) and the list filters here: a rule changed on one side only shows a wrong number. The
  // SQL arms of 20270412120000 run the count over this same mix and expect the same lines.
  it('lists exactly the lines of the mix that the database counts', async () => {
    const tables: Record<string, unknown[]> = {
      doc201_sheet_checks: COUNT_MIX.lines,
      employees: COUNT_MIX.employees.map((e) => ({ ...e, guard_code: null, full_name: 'Kilo, Alpha' })),
      employee_document_records: COUNT_MIX.records,
      doc201_renewal_submissions: [],
    }
    m.admin = makeFakeAdmin((table, calls) => {
      const openOnly = calls.some(([method, args]) => method === 'is' && args[0] === 'closed_at' && args[1] === null)
      return { data: openOnly ? tables[table].filter((r: any) => r.closed_at === null) : tables[table] }
    }).admin
    const res = await loadSheetChecks()
    if (!('ok' in res)) throw new Error(res.error)
    expect(res.data.items.map((i) => i.id).sort((a, b) => a - b)).toEqual(COUNT_MIX.listed)
  })

  it('"waiting for HR" holds only while the app still has the date that answer was about', async () => {
    const items = await load(
      [line(1, { decision: 'app_right' }), line(2, { decision: 'app_right' })],
      [record(1), record(2, { expiry_date: '2027-02-01' })],
    )
    expect(items.map((i) => i.waitingForHr)).toEqual([true, false])
  })

  it('offers no sheet date that is not after the issue date of the document', async () => {
    const items = await load([line(1), line(2)], [record(1, { issue_date: '2027-03-01' }), record(2, { issue_date: '2027-02-28' })])
    expect(items.map((i) => i.generation)).toEqual([null, 'gen'])
  })

  it('names an approved renewal by the date HR approved, not the one first proposed', async () => {
    const submission = (id: number, over: Record<string, unknown>) =>
      ({ employee_id: 'e1', document_type_id: `t${id}`, proposed_expiry: '2027-01-01', approved_expiry: null, decided_at: '2026-06-01', ...over })
    const items = await load(
      [line(1), line(2), line(3)], [record(1), record(2), record(3)],
      [submission(1, { approved_expiry: '2027-01-10' }), submission(2, { proposed_expiry: '2027-01-10' }), submission(3, { proposed_expiry: '2027-01-10', approved_expiry: '2027-04-01' })],
    )
    expect(items.map((i) => i.fromApprovedRenewal)).toEqual([true, true, false])
  })
})
