// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { licenceRow, TODAY, DET_A, DET_B } from '@/lib/doc201/__tests__/licence-rows-fixture'
import { MAX_TICKED_LICENCES } from '@/lib/doc201/licence-list'

// The supervisor portal's Licences exporters: the portal gate FIRST (nothing read, no service-role client built), then resolveRosterScope
// (a supervisor reads only their detachments; an admin only what the URL names, never every guard), `ids` and `detachment` outside the
// scope match nothing.
// The commander read is its own seam (lib/doc201/detachment-commanders.test.ts): these tests are about the list, scope and exports.
vi.mock('@/lib/doc201/detachment-commanders', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/detachment-commanders')>()), withDetachmentCommanders: async (_a: unknown, rows: unknown[]) => rows }))
const h = vi.hoisted(() => ({ gate: vi.fn(), rows: [] as any[], rpc: vi.fn(), makeAdmin: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.gate }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.makeAdmin(); return { rpc: h.rpc } } }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-11-14' }))

import { GET as pdf } from './pdf/route'
import { GET as xlsx } from './xlsx/route'

const SUPERVISOR = { userId: 'u1', roles: ['supervisor'], isAdmin: false, isSupervisor: true, employeeId: 'e9', detachmentIds: [DET_A], detachments: [], supervisors: [], clients: [] }
const ADMIN = { userId: 'u2', roles: ['admin'], isAdmin: true, isSupervisor: false, employeeId: null, detachmentIds: [DET_A, DET_B], detachments: [], supervisors: [], clients: [] }
const NO_SITES = { ...SUPERVISOR, detachmentIds: [] as string[] }

const toRpc = (r: ReturnType<typeof licenceRow>, total: number) => ({
  employee_id: r.employeeId, full_name: r.fullName, guard_code: r.guardCode, status: r.status, detachment_id: r.detachmentId,
  detachment_name: r.detachmentName, licence_expiry_date: r.licenceExpiryDate,
  renewal_in_review: r.renewalInReview, submission_marker_missing: r.submissionMarkerMissing, hard_copy_state: r.hardCopyState,
  last_notice_at: r.lastNoticeAt, total_count: total,
})

beforeEach(() => {
  vi.resetAllMocks()
  h.gate.mockResolvedValue(SUPERVISOR)
  h.rows = Array.from({ length: 5 }, (_, i) => licenceRow(i + 1))
  // Stand-in for the SQL function: honours p_scope / p_all the way the real one does (a scope, never "everyone" for NULL + false).
  h.rpc.mockImplementation(async (_fn: string, a: { p_scope: string[] | null; p_all: boolean; p_limit: number; p_offset: number }) => {
    const visible = a.p_all ? h.rows : h.rows.filter((r) => (a.p_scope ?? []).includes(r.detachmentId))
    return { data: visible.slice(a.p_offset, a.p_offset + a.p_limit).map((r) => toRpc(r, visible.length)), error: null }
  })
})

describe.each([['pdf', pdf], ['xlsx', xlsx]] as const)('portal licences/%s route auth and scope', (_k, GET) => {
  it('a signed-in account with neither role: constant 403, nothing read, no admin client built', async () => {
    h.gate.mockRejectedValue(new Error('Forbidden: supervisor or admin role required'))
    const res = await GET(new Request('http://x/r'))
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('Forbidden')
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a signed-out caller is redirected by the gate (control flow re-thrown), nothing read', async () => {
    h.gate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' }))
    await expect(GET(new Request('http://x/r'))).rejects.toThrow('NEXT_REDIRECT')
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a supervisor reads with THEIR detachments as the scope, never all-guards', async () => {
    await GET(new Request('http://x/r'))
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_all: false, p_scope: [DET_A], p_today: TODAY })
  })
  it('an admin with no ?det / ?sup / ?view has no scope: 403 and nothing read (never all guards)', async () => {
    h.gate.mockResolvedValue(ADMIN)
    const res = await GET(new Request('http://x/r'))
    expect(res.status).toBe(403)
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('an admin reads only the detachment the URL names, with all:false', async () => {
    h.gate.mockResolvedValue(ADMIN)
    await GET(new Request(`http://x/r?det=${DET_B}`))
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_all: false, p_scope: [DET_B] })
  })
  it('a supervisor with no assigned detachment: 403, nothing read', async () => {
    h.gate.mockResolvedValue(NO_SITES)
    const res = await GET(new Request('http://x/r'))
    expect(res.status).toBe(403)
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a det outside the supervisor scope is a constant 403 and nothing is read', async () => {
    const res = await GET(new Request(`http://x/r?det=${DET_B}`))
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('Forbidden')
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('an out-of-scope ?detachment= filter reads nothing (no RPC call)', async () => {
    await GET(new Request(`http://x/r?detachment=${DET_B}`))
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a malformed ids is a fixed 400 that echoes nothing', async () => {
    const res = await GET(new Request('http://x/r?ids=zzz-secret'))
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('zzz-secret')
  })
  it('more than MAX_TICKED_LICENCES ids is a 400 that reads nothing; exactly the cap is accepted', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => licenceRow(i + 1).employeeId).join(',')
    const res = await GET(new Request(`http://x/r?ids=${ids(MAX_TICKED_LICENCES + 1)}`))
    expect(res.status).toBe(400)
    expect(h.rpc).not.toHaveBeenCalled()
    h.rpc.mockResolvedValue({ data: [], error: null })
    expect((await GET(new Request(`http://x/r?ids=${ids(MAX_TICKED_LICENCES)}`))).status).not.toBe(400)
  })
})

describe('portal licences/xlsx route output', () => {
  const names = async (res: Response) => {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const out: string[] = []
    wb.worksheets[0].eachRow((r, n) => { if (n > 5) out.push(String(r.getCell(2).value)) })
    return out
  }
  it('exports only the scope guards: a guard of another detachment is not in the file', async () => {
    h.rows = [licenceRow(1), licenceRow(2, { detachmentId: DET_B, detachmentName: 'Beta Site' })]
    const res = await xlsx(new Request('http://x/r'))
    expect(res.status).toBe(200)
    expect(await names(res)).toEqual(['Guard, Test 1'])
  })
  it('ids outside the scope are ignored; in-scope ticked ones come through', async () => {
    h.rows = [licenceRow(1), licenceRow(2, { detachmentId: DET_B, detachmentName: 'Beta Site' })]
    const qs = new URLSearchParams({ ids: [h.rows[0].employeeId, h.rows[1].employeeId].join(',') })
    const res = await xlsx(new Request(`http://x/r?${qs}`))
    expect(await names(res)).toEqual(['Guard, Test 1'])
    expect(res.headers.get('Content-Disposition')).toContain('201-licences-ticked1-')
  })
})

describe('portal licences/pdf route output', () => {
  it('an inline PDF, never cached', async () => {
    const res = await pdf(new Request('http://x/r'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  }, 30000)
})

describe('portal licences exports: window=nodate', () => {
  beforeEach(() => { h.rows = [licenceRow(1, { licenceExpiryDate: null }), licenceRow(2, { detachmentId: DET_B, detachmentName: 'Beta Site', licenceExpiryDate: null })] })
  it('the gate and the scope still come first: no scope = 403 and nothing read', async () => {
    h.gate.mockResolvedValue(ADMIN)
    expect((await xlsx(new Request('http://x/r?window=nodate'))).status).toBe(403)
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a supervisor reads the no-date function with THEIR detachments (p_all false) and the file is named -no-date', async () => {
    const res = await xlsx(new Request('http://x/r?window=nodate'))
    expect(res.status).toBe(200)
    expect(h.rpc.mock.calls[0][0]).toBe('doc201_licence_no_date_rows')
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_all: false, p_scope: [DET_A] })
    expect(h.rpc.mock.calls[0][1]).not.toHaveProperty('p_today')
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="201-licences-no-date-${TODAY}.xlsx"`)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const out: string[] = []
    wb.worksheets[0].eachRow((r, n) => { if (n > 5) out.push(String(r.getCell(2).value)) })
    expect(out).toEqual(['Guard, Test 1'])
  })
  it('the PDF is named -no-date', async () => {
    const res = await pdf(new Request('http://x/r?window=nodate'))
    expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="201-licences-no-date-${TODAY}.pdf"`)
  }, 30000)
})
