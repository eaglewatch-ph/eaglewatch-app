// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { licenceRow, TODAY } from '@/lib/doc201/__tests__/licence-rows-fixture'
import { MAX_TICKED_LICENCES } from '@/lib/doc201/licence-list'

// Both Licences exporters: auth FIRST (constant 403, nothing read, no service-role client built), the same list params, `ids` intersected
// with the filtered population, fixed text on failure and no personal data in the log.
// The commander read is its own seam (lib/doc201/detachment-commanders.test.ts): these tests are about the list, scope and exports.
vi.mock('@/lib/doc201/detachment-commanders', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/detachment-commanders')>()), withDetachmentCommanders: async (_a: unknown, rows: unknown[]) => rows }))
const h = vi.hoisted(() => ({ gate: vi.fn(), rows: [] as any[], rpc: vi.fn(), makeAdmin: vi.fn() }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: h.gate }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.makeAdmin(); return { rpc: h.rpc } } }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-11-14' }))

import { GET as pdf } from './pdf/route'
import { GET as xlsx } from './xlsx/route'

const toRpc = (r: ReturnType<typeof licenceRow>, total: number) => ({
  employee_id: r.employeeId, full_name: r.fullName, guard_code: r.guardCode, status: r.status, detachment_id: r.detachmentId,
  detachment_name: r.detachmentName, licence_expiry_date: r.licenceExpiryDate,
  renewal_in_review: r.renewalInReview, submission_marker_missing: r.submissionMarkerMissing, hard_copy_state: r.hardCopyState,
  last_notice_at: r.lastNoticeAt, total_count: total,
})
const set = (n: number) => { h.rows = Array.from({ length: n }, (_, i) => licenceRow(i + 1)) }

beforeEach(() => {
  vi.resetAllMocks()
  h.gate.mockResolvedValue(null)
  set(5)
  h.rpc.mockImplementation(async (_fn: string, a: { p_limit: number; p_offset: number }) => ({
    data: h.rows.slice(a.p_offset, a.p_offset + a.p_limit).map((r) => toRpc(r, h.rows.length)), error: null,
  }))
})

describe.each([['pdf', pdf], ['xlsx', xlsx]] as const)('licences/%s route auth and ids', (_k, GET) => {
  it('no 201 access: the gate answers (403 / 401), nothing is read and no admin client is built', async () => {
    for (const [status, body] of [[403, 'Forbidden'], [401, 'Unauthorized']] as const) {
      h.gate.mockResolvedValue(new Response(body, { status }))
      const res = await GET(new Request('http://x/r?window=expired'))
      expect(res.status).toBe(status)
      expect(await res.text()).toBe(body)
    }
    expect(h.gate).toHaveBeenCalledWith('deployment')
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('reads with the all-guards scope the gate earned', async () => {
    await GET(new Request('http://x/r'))
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_all: true, p_scope: null, p_today: TODAY })
  })
  it('passes the list filters to the RPC', async () => {
    await GET(new Request('http://x/r?month=2026-12&pending=1&q=cruz&sort=name:desc'))
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_from: '2026-12-01', p_to: '2026-12-31', p_include_pending: true, p_search: 'cruz', p_sort: 'name:desc' })
  })
  it('a malformed, empty or too long ids is a fixed 400 that echoes nothing and reads nothing', async () => {
    const many = Array.from({ length: MAX_TICKED_LICENCES + 1 }, (_, i) => licenceRow(i + 1).employeeId).join(',')
    for (const qs of ['ids=zzz-secret', 'ids=', `ids=${many}`]) {
      const res = await GET(new Request(`http://x/r?${qs}`))
      expect(res.status, qs).toBe(400)
      expect(await res.text()).not.toContain('zzz-secret')
    }
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a failed read is a handled constant error: no stack, no personal data in the response or the log', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockResolvedValue({ data: null, error: { message: 'Guard, Test 1 leaked' } })
    const res = await GET(new Request('http://x/r'))
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('leaked')
    expect(JSON.stringify(log.mock.calls)).not.toContain('Guard, Test')
    expect(JSON.stringify(log.mock.calls)).not.toContain('leaked')
    log.mockRestore()
  })
})

describe('licences/pdf route output', () => {
  it('an inline PDF with the list title in the file name, never cached', async () => {
    const res = await pdf(new Request('http://x/r?title=Pwned'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="201-licences-${TODAY}.pdf"`)
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000)
  }, 30000)
})

describe('licences/xlsx route output', () => {
  const read = async (res: Response) => {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const ws = wb.worksheets[0]
    const names: string[] = []
    ws.eachRow((r, n) => { if (n > 5) names.push(String(r.getCell(2).value)) })
    return names
  }
  it('2,350 mocked rows (3 chunks) = 2,350 data rows, every guard once', async () => {
    set(2350)
    const res = await xlsx(new Request('http://x/r'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="201-licences-${TODAY}.xlsx"`)
    const names = await read(res)
    expect(names).toHaveLength(2350)
    expect(new Set(names).size).toBe(2350)
    expect(h.rpc).toHaveBeenCalledTimes(3)
  }, 60000)
  it('ids outside the filtered population are ignored; ticked ones come through', async () => {
    const qs = new URLSearchParams({ ids: [h.rows[1].employeeId, licenceRow(99).employeeId].join(',') })
    const res = await xlsx(new Request(`http://x/r?${qs}`))
    expect(await read(res)).toEqual(['Guard, Test 2'])
    expect(res.headers.get('Content-Disposition')).toContain('201-licences-ticked1-')
  })
})

describe('licences exports: window=nodate', () => {
  beforeEach(() => { h.rows = Array.from({ length: 3 }, (_, i) => licenceRow(i + 1, { licenceExpiryDate: null })) })
  const read = async (res: Response) => {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    const out: string[] = []
    wb.worksheets[0].eachRow((r, n) => { if (n > 5) out.push(String(r.getCell(2).value)) })
    return out
  }
  it('the gate still answers first: 403, nothing read, no admin client', async () => {
    h.gate.mockResolvedValue(new Response('Forbidden', { status: 403 }))
    for (const GET of [pdf, xlsx]) expect((await GET(new Request('http://x/r?window=nodate'))).status).toBe(403)
    expect(h.makeAdmin).not.toHaveBeenCalled()
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('the window reaches the no-date function (its 7 params, all guards), and the file carries a -no-date suffix', async () => {
    const res = await xlsx(new Request('http://x/r?window=nodate&pending=1&q=cruz'))
    expect(res.status).toBe(200)
    expect(h.rpc.mock.calls[0][0]).toBe('doc201_licence_no_date_rows')
    expect(h.rpc.mock.calls[0][1]).toEqual({ p_include_pending: true, p_scope: null, p_all: true, p_search: 'cruz', p_sort: 'name:asc', p_limit: 1000, p_offset: 0 })
    expect(res.headers.get('Content-Disposition')).toBe(`attachment; filename="201-licences-no-date-${TODAY}.xlsx"`)
    expect(await read(res)).toEqual(['Guard, Test 1', 'Guard, Test 2', 'Guard, Test 3'])
  })
  it('the PDF is named -no-date too, and a ticked one keeps the ticked marker', async () => {
    const res = await pdf(new Request(`http://x/r?window=nodate&ids=${h.rows[0].employeeId}`))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe(`inline; filename="201-licences-no-date-ticked1-${TODAY}.pdf"`)
  }, 30000)
})
