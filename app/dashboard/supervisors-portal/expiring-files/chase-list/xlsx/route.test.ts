// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import ExcelJS from 'exceljs'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows, copy } from '@/lib/doc201/__tests__/chase-selection-fixtures'

// The portal Excel twin of the chase-list PDF: same supervisor/admin gate, same out-of-scope refusal, same ?types= selection, same sheet
// as the admin workbook.
const h = vi.hoisted(() => ({
  access: vi.fn(),
  loader: vi.fn(),
  detLookups: [] as string[],
  lastImport: vi.fn(async (..._a: unknown[]) => ({ fileDate: '2026-11-03', importedAt: '2026-11-04T01:00:00Z' })),
  admin: { client: 'service-role' },
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: h.access }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        eq: (_col: string, id: string) => ({
          maybeSingle: async () => {
            h.detLookups.push(id)
            return { data: (globalThis as any).__missingDet ? null : { id, name: 'Det One' }, error: null }
          },
        }),
      }),
    }),
    rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }),
  }),
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: h.lastImport }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/overview/queries', () => ({ loadDetachmentDocRows: h.loader }))

import { GET } from './route'

const call = (qs = '?det=d1') => GET(new NextRequest(`http://x/dashboard/supervisors-portal/expiring-files/chase-list/xlsx${qs}`))
async function read(res: Response) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
  return wb.worksheets[0]
}
const headerRow = (ws: ExcelJS.Worksheet) => (ws.getRow(7).values as unknown[]).slice(1)
const dataRows = (ws: ExcelJS.Worksheet) => { const out: ExcelJS.Row[] = []; ws.eachRow((r, n) => { if (n > 7) out.push(r) }); return out }

beforeEach(() => {
  h.access.mockReset().mockResolvedValue({ isAdmin: false, detachmentIds: ['d1'] })
  h.loader.mockReset().mockImplementation(async () => chaseFixtureRows())
  h.detLookups.length = 0
  h.lastImport.mockClear()
  ;(globalThis as any).__copyRows = COPY_ROWS
  ;(globalThis as any).__missingDet = false
})

describe('supervisor portal chase-list Excel route', () => {
  it('refuses a caller the gate refuses: no workbook and nothing is loaded', async () => {
    h.access.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.loader).not.toHaveBeenCalled()
  })

  it('404s without ?det= and for a detachment outside a supervisor\'s scope, before any lookup or load', async () => {
    expect((await call('')).status).toBe(404)
    const res = await call('?det=other')
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('Detachment not found.')
    expect(h.detLookups).toEqual([])
    expect(h.loader).not.toHaveBeenCalled()
    expect(h.lastImport).not.toHaveBeenCalled()
  })

  // Catches: the "data as of" line going blank for a supervisor.
  it('reads the last import with the service role', async () => {
    await call()
    expect(h.lastImport.mock.calls).toEqual([[h.admin]])
  })

  it('lets an admin download any existing detachment, and 404s one that does not exist', async () => {
    h.access.mockResolvedValue({ isAdmin: true, detachmentIds: [] })
    expect((await call('?det=anything')).status).toBe(200)
    ;(globalThis as any).__missingDet = true
    expect((await call('?det=anything')).status).toBe(404)
  })

  it('downloads an attachment for an in-scope detachment, never cached, with the admin-style filename', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="201-compliance-Det-One-\d{4}-\d{2}-\d{2}\.xlsx"$/)
    expect(h.loader.mock.calls[0][0]).toBe('d1')
  })

  it('writes the same sheet as the admin workbook: title block, header row and one row per guard', async () => {
    const ws = await read(await call())
    expect(ws.getCell('A1').value).toBe('201 Files — Det One')
    expect(ws.getCell('A2').value).toBe('All documents')
    expect(ws.getCell('A5').value).toBe('3 expired · 0 never filed · 0 expiring ≤30d · 2 guards')
    expect(headerRow(ws)).toContain('Drug Test status')
    expect(dataRows(ws).map((r) => r.getCell(1).value)).toEqual(['Alpha Guard', 'Bravo Guard'])
  })

  it('?types= applies the document filter to the loader, the columns, and the guards (no Bring original column)', async () => {
    const res = await call(`?det=d1&types=${ALL_BUT_DRUG}`)
    expect(res.headers.get('Content-Disposition')).toContain('-filtered-')
    expect(h.loader.mock.calls[0][3]).toEqual(ALL_BUT_DRUG.split(','))
    const ws = await read(res)
    expect(String(ws.getCell('A2').value)).toMatch(/^Selected documents \(/)
    const header = headerRow(ws).map(String)
    expect(header.some((c) => c.startsWith('Drug Test'))).toBe(false)
    const rows = dataRows(ws)
    expect(rows.map((r) => r.getCell(1).value)).toEqual(['Alpha Guard'])
    expect(header).not.toContain('Bring original')
  })

  it('answers a fixed plain-text 500 on failure and leaks nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loader.mockRejectedValue(new Error('secret-detail Juan Dela Cruz'))
    const res = await call()
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Type')).toContain('text/plain')
    const body = await res.text()
    expect(body).not.toContain('secret-detail')
    expect(body).not.toContain('Juan')
    err.mockRestore()
  })

  it('does NOT list a guard who owes only an original, nor an orphan missing from the roster read (owner 2026-11-12)', async () => {
    ;(globalThis as any).__copyRows = [
      copy('g2', 'Bravo Guard', 'nbi_clearance', 'NBI'),                                  // clean under ALL_BUT_DRUG: an original is all he owes
      copy('orphan-1', 'Zulu Orphan', 'lesc', 'LESC'),                                    // owes an original for this site, not in the roster rows
    ]
    const ws = await read(await call(`?det=d1&types=${ALL_BUT_DRUG}`))
    expect(dataRows(ws).map((r) => r.getCell(1).value)).toEqual(['Alpha Guard'])
    expect(headerRow(ws).map(String)).not.toContain('Bring original')
    expect(ws.getCell('A5').value).toBe('1 expired · 0 never filed · 0 expiring ≤30d · 1 guard')
  })
})
