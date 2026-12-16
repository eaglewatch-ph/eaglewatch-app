// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows, copy } from '@/lib/doc201/__tests__/chase-selection-fixtures'

// The Excel route: same gate as the PDF route, same ?types= selection, same rows as the screen/PDF (documents only: no paper originals, owner 2026-11-12), hardened against formula injection.
const h = vi.hoisted(() => ({ gate: vi.fn(), loader: vi.fn(), rows: null as unknown as () => unknown }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: (globalThis as any).__detName ?? 'Det One' }, error: null }) }) }) }),
    rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }),
  }),
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => ({ fileDate: '2026-11-03', importedAt: '2026-11-04T01:00:00Z' }) }))
vi.mock('../../../overview/queries', () => ({ loadDetachmentDocRows: h.loader }))

import { GET } from './route'

const call = (qs = '') => GET(new Request(`http://x/xlsx${qs}`), { params: Promise.resolve({ id: 'd1' }) })
async function read(res: Response) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
  return wb.worksheets[0]
}
const headerRow = (ws: ExcelJS.Worksheet) => (ws.getRow(7).values as unknown[]).slice(1)
const dataRows = (ws: ExcelJS.Worksheet) => { const out: ExcelJS.Row[] = []; ws.eachRow((r, n) => { if (n > 7) out.push(r) }); return out }

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue(undefined)
  h.loader.mockReset().mockImplementation(async () => chaseFixtureRows())
  ;(globalThis as any).__copyRows = COPY_ROWS
  ;(globalThis as any).__detName = 'Det One'
})

describe('detachment chase Excel route', () => {
  it('is behind the deployment-section gate: a denied caller gets no workbook and nothing is loaded', async () => {
    h.gate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.gate).toHaveBeenCalledWith('deployment')
    expect(h.loader).not.toHaveBeenCalled()
  })

  it('downloads an attachment, never cached, with the PDF-style filename', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="201-compliance-Det-One-\d{4}-\d{2}-\d{2}\.xlsx"$/)
  })

  it('writes the title block, a frozen + filtered header row and one row per guard (all documents)', async () => {
    const ws = await read(await call())
    expect(ws.getCell('A1').value).toBe('201 Files — Det One')
    expect(ws.getCell('A2').value).toBe('All documents')
    expect(String(ws.getCell('A3').value)).toMatch(/^Generated /)
    expect(ws.getCell('A4').value).toBe('Data as of Nov 3, 2026 · imported Nov 4, 2026')
    expect(ws.getCell('A5').value).toBe('3 expired · 0 never filed · 0 expiring ≤30d · 2 guards')
    expect(headerRow(ws)).toEqual([
      'Guard', 'Role', 'Guard code',
      'Neuro-Psych status', 'Neuro-Psych expiry', 'Drug Test status', 'Drug Test expiry', 'NBI status', 'NBI expiry', 'Barangay status', 'Barangay expiry',
      'Police status', 'Police expiry', 'APE status', 'APE expiry', 'Chest PA status', 'Chest PA expiry', 'Training status', 'Training expiry', 'LESC status', 'LESC expiry',
      'Expired', 'Never filed', 'Expiring ≤30d',
    ])
    expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 3, ySplit: 7 })
    expect(ws.autoFilter).toBeTruthy()
    const rows = dataRows(ws)
    expect(rows.map((r) => r.getCell(1).value)).toEqual(['Alpha Guard', 'Bravo Guard'])
    // Drug Test: a status word, a REAL date, and the grid's red tone.
    const alpha = rows[0]
    expect(alpha.getCell(2).value).toBe('Guard')                    // Role column, right after the name
    expect(alpha.getCell(6).value).toBe('Expired')
    expect(alpha.getCell(7).value).toBeInstanceOf(Date)
    expect((alpha.getCell(7).value as Date).toISOString().slice(0, 10)).toBe('2026-10-01')
    expect(alpha.getCell(7).numFmt).toBe('mmm d, yyyy')
    expect((alpha.getCell(6).fill as any).fgColor.argb).toBe('FFFEE2E2')
    expect(alpha.getCell(4).value).toBe('OK')                       // Neuro-Psych: in date -> green
    expect((alpha.getCell(4).fill as any).fgColor.argb).toBe('FFDCFCE7')
    // No Bring original column: the last cell is the Expiring count.
    expect(alpha.cellCount).toBe(24)
  })

  it('?types= drops the excluded document columns, and the guards left with nothing', async () => {
    const res = await call(`?types=${ALL_BUT_DRUG}`)
    expect(res.headers.get('Content-Disposition')).toContain('-filtered-')
    expect(h.loader.mock.calls[0][3]).toEqual(ALL_BUT_DRUG.split(','))
    const ws = await read(res)
    expect(String(ws.getCell('A2').value)).toMatch(/^Selected documents \(Neuro-Psych, NBI,/)
    expect(String(ws.getCell('A2').value)).not.toContain('Drug Test')
    const header = headerRow(ws).map(String)
    expect(header.some((c) => c.startsWith('Drug Test'))).toBe(false)
    expect(header).toContain('NBI status')
    const rows = dataRows(ws)
    expect(rows.map((r) => r.getCell(1).value)).toEqual(['Alpha Guard'])      // Bravo's only gap was Drug Test
    expect(ws.getCell('A5').value).toBe('1 expired · 0 never filed · 0 expiring ≤30d · 1 guard')
    expect(header).not.toContain('Bring original')
  })

  it('neutralizes a formula-looking guard name (and a hostile detachment name never starts a cell)', async () => {
    ;(globalThis as any).__detName = '=HYPERLINK("http://evil.invalid","x")'
    h.loader.mockImplementation(async () => {
      const r = chaseFixtureRows()
      r.rows[0].guard.fullName = '=cmd|\' /C calc\'!A0'
      return r
    })
    const ws = await read(await call())
    const name = ws.getCell('A8').value as string
    expect(name.startsWith("'")).toBe(true)
    expect(ws.getCell('A8').numFmt).toBe('@')
    // The title is prefixed ("201 Files — …"), so a hostile detachment name can never start a formula.
    expect(String(ws.getCell('A1').value).startsWith('201 Files')).toBe(true)
    for (const row of dataRows(ws)) {
      const v = row.getCell(1).value
      expect(typeof v === 'string' && /^[=+\-@]/.test(v)).toBe(false)
    }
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
    expect(err).toHaveBeenCalledWith('[xlsx] generation failed', expect.objectContaining({ context: expect.any(String) }))
    err.mockRestore()
  })

  it('does NOT list a guard who owes only an original, nor an orphan missing from the roster read (owner 2026-11-12)', async () => {
    ;(globalThis as any).__copyRows = [
      copy('g2', 'Bravo Guard', 'nbi_clearance', 'NBI'),                                  // clean under ALL_BUT_DRUG: an original is all he owes
      copy('orphan-1', 'Zulu Orphan', 'lesc', 'LESC'),                                    // owes an original for this site, not in the roster rows
    ]
    const ws = await read(await call(`?types=${ALL_BUT_DRUG}`))
    expect(dataRows(ws).map((r) => r.getCell(1).value)).toEqual(['Alpha Guard'])
    expect(headerRow(ws).map(String)).not.toContain('Bring original')
    expect(ws.getCell('A5').value).toBe('1 expired · 0 never filed · 0 expiring ≤30d · 1 guard')
  })
})
