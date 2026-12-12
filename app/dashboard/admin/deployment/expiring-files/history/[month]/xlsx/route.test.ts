// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import type { MonthEndRow } from '@/lib/doc201/month-end-list'

const h = vi.hoisted(() => ({ gate: vi.fn(), load: vi.fn(), makeClient: vi.fn() }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: h.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => { h.makeClient(); return { tag: 'user-client' } } }))
vi.mock('@/lib/datetime/pht', async (orig) => ({ ...(await orig<typeof import('@/lib/datetime/pht')>()), todayPHT: () => '2026-12-05' }))
vi.mock('@/lib/doc201/month-end-list', async () => {
  const actual = await vi.importActual<typeof import('@/lib/doc201/month-end-list')>('@/lib/doc201/month-end-list')
  return { ...actual, loadMonthEndListAll: h.load }
})

import { GET } from './route'

const row = (i: number): MonthEndRow => ({
  employeeId: `e${i}`, guardName: `Guard ${i}`, employeeNo: `G${i}`, detachmentId: 'd1', detachmentName: 'Alpha', docKey: 'nbi_clearance', recordId: `r${i}`,
  outstandingExpiry: '2026-10-01', proof: 'expired_record', pendingRenewal: false, today: { kind: 'outstanding' }, movedTo: null, nowAt: 'Alpha',
})
const ctx = (month: string) => ({ params: Promise.resolve({ month }) })
const MARKER = { method: 'month-end' as const, frozenAt: '2026-12-01T00:20:00Z', rebuiltAt: null, rebuiltByName: null }

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.gate.mockResolvedValue(null)
  h.load.mockResolvedValue({ state: 'ok', marker: MARKER, total: 3, rows: [row(1), row(2), row(3)], page: 1 })
})

describe('month-end list xlsx route', () => {
  it('no access: the gate answers as-is and nothing is read [catches: the export reachable without the section gate]', async () => {
    h.gate.mockResolvedValue(new Response('Forbidden', { status: 403 }))
    const res = await GET(new Request('http://x/r'), ctx('2026-11'))
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('Forbidden')
    expect(h.gate).toHaveBeenCalledWith('deployment')
    expect(h.makeClient).not.toHaveBeenCalled()
    expect(h.load).not.toHaveBeenCalled()
  })

  it('a month with no list is a 404 JSON (a bad month never reads)', async () => {
    h.load.mockResolvedValue({ state: 'no_list', reason: 'unavailable' })
    const res = await GET(new Request('http://x/r'), ctx('2026-11'))
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'No list for this month' })
    h.load.mockClear()
    expect((await GET(new Request('http://x/r'), ctx('2026-13'))).status).toBe(404)
    expect(h.load).not.toHaveBeenCalled()
  })

  it('a failed or inconsistent read is a fixed-text 5xx, never a short file', async () => {
    h.load.mockResolvedValue({ state: 'error' })
    const res = await GET(new Request('http://x/r'), ctx('2026-11'))
    expect(res.status).toBe(500)
    expect(res.headers.get('content-type')).toMatch(/text\/plain/)
    expect(await res.text()).toMatch(/Excel export failed/)
  })

  it('passes the page\'s filters through, and the workbook has exactly the rows the loader returned [catches: the download disagreeing with the screen]', async () => {
    const res = await GET(new Request('http://x/r?doc=lesc,chest_xray&det=11111111-1111-4111-8111-111111111111&q=ana&today=outstanding&page=4'), ctx('2026-11'))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="201-outstanding-2026-11-filtered-2026-12-05.xlsx"')
    expect(h.load).toHaveBeenCalledWith(
      { tag: 'user-client' }, '2026-11',
      { docs: ['chest_xray', 'lesc'], detachmentId: '11111111-1111-4111-8111-111111111111', q: 'ana', today: 'outstanding', page: 4 },
      '2026-12-05',
    )
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await res.arrayBuffer()) as never)
    const ws = wb.worksheets[0]
    let n = 0
    ws.eachRow((_r, i) => { if (i > 5) n++ })
    expect(n).toBe(3)
  })

  it('the workbook carries the rebuild caveat of a repaired month [catches: the marker dropped between the loader and the file]', async () => {
    h.load.mockResolvedValue({ state: 'ok', marker: { ...MARKER, rebuiltAt: '2026-12-09T03:00:00Z' }, total: 1, rows: [row(1)], page: 1 })
    const res = await GET(new Request('http://x/r'), ctx('2026-11'))
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load((await res.arrayBuffer()) as never)
    expect(String(wb.worksheets[0].getCell('A2').value)).toMatch(/rebuilt on Dec 9, 2026/i)
  })
})
