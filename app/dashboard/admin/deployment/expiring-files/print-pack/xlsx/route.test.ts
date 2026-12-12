// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'
import { MAX_PACK_DETACHMENTS } from '@/lib/doc201/chase-downloads'

// The pack Excel: same gate/selection/det semantics as the PDF pack. "All guards" (Detachment first, frozen, filtered) + one sheet per detachment.
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const h = vi.hoisted(() => ({ gate: vi.fn(), loader: vi.fn(), names: {} as Record<string, string> }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }) }) }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => ({ fileDate: '2026-11-03', importedAt: '2026-11-04T01:00:00Z' }) }))
vi.mock('../../overview/queries', () => ({ loadAllDetachmentDocRows: h.loader }))

import { GET } from './route'

/** Each detachment gets its own copy of the two-guard fixture (distinct guard ids so the pack has 2 x n guards). */
function groups(ids: string[]) {
  return ids.map((id) => {
    const { rows } = chaseFixtureRows()
    for (const r of rows) r.guard = { ...r.guard, id: `${id}-${r.guard.id}` }
    return { detachmentId: id, detachmentName: h.names[id] ?? `Det ${id.slice(0, 2)}`, rows }
  })
}
/** The real loader returns the pack's own order (backlog desc), never the order of the ids asked for. */
const loaded = (ids?: string[]) => groups([A, B, C]).filter((g) => !ids || ids.includes(g.detachmentId))
const call = (qs = '') => GET(new Request(`http://x/xlsx${qs}`))
async function read(res: Response) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
  return wb
}
const header = (ws: ExcelJS.Worksheet) => (ws.getRow(7).values as unknown[]).slice(1)
const body = (ws: ExcelJS.Worksheet) => { const out: ExcelJS.Row[] = []; ws.eachRow((r, n) => { if (n > 7) out.push(r) }); return out }

beforeEach(() => {
  h.gate.mockReset().mockResolvedValue(undefined)
  h.names = { [A]: 'Det Alpha', [B]: 'Det Bravo', [C]: 'Det Charlie' }
  // Behaves like the real loader: only the named detachments come back.
  h.loader.mockReset().mockImplementation(async (_today: string, _keys: unknown, ids?: string[]) => loaded(ids))
  ;(globalThis as any).__copyRows = COPY_ROWS
})

describe('print pack Excel route', () => {
  it('is behind the deployment-section gate: a denied caller gets no workbook and nothing is loaded', async () => {
    h.gate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    await expect(call()).rejects.toThrow('NEXT_REDIRECT')
    expect(h.gate).toHaveBeenCalledWith('deployment')
    expect(h.loader).not.toHaveBeenCalled()
  })

  it('downloads an attachment, never cached; no det = every detachment: "All guards" first, then one sheet each', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="201-chase-pack-\d{4}-\d{2}-\d{2}\.xlsx"$/)
    expect(h.loader.mock.calls[0][2]).toBeUndefined()
    const wb = await read(res)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['All guards', 'Det Alpha', 'Det Bravo', 'Det Charlie'])
  })

  it('"All guards": Detachment column first, frozen against it + the guard columns, filtered, every guard of every detachment', async () => {
    const ws = (await read(await call())).worksheets[0]
    expect(header(ws).slice(0, 5)).toEqual(['Detachment', 'Guard', 'Role', 'Guard code', 'Neuro-Psych status'])
    expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 4, ySplit: 7 })
    expect(ws.autoFilter).toBeTruthy()
    const rows = body(ws)
    expect(rows).toHaveLength(6)                                                   // 3 detachments x 2 guards
    expect(rows.map((r) => r.getCell(1).value)).toEqual(['Det Alpha', 'Det Alpha', 'Det Bravo', 'Det Bravo', 'Det Charlie', 'Det Charlie'])
    // The document cells moved one column right: Drug Test status is column 7 here (6 on a detachment sheet; Role sits after the name).
    expect(rows[0].getCell(7).value).toBe('Expired')
    expect((rows[0].getCell(8).value as Date).toISOString().slice(0, 10)).toBe('2026-10-01')
    expect(rows[0].getCell(8).numFmt).toBe('mmm d, yyyy')
    expect(String(ws.getCell('A5').value)).toBe('9 expired · 0 never filed · 0 expiring ≤30d · 6 guards')
  })

  it('a detachment sheet keeps the single-detachment layout (no Detachment column)', async () => {
    const wb = await read(await call())
    const ws = wb.getWorksheet('Det Bravo')!
    expect(ws.getCell('A1').value).toBe('201 Files — Det Bravo')
    expect(header(ws).slice(0, 4)).toEqual(['Guard', 'Role', 'Guard code', 'Neuro-Psych status'])
    expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 3, ySplit: 7 })
    expect(body(ws).map((r) => r.getCell(1).value)).toEqual(['Alpha Guard', 'Bravo Guard'])
  })

  it('det= renders only those detachments (de-duplicated) and marks the filename', async () => {
    const res = await call(`?det=${C},${A},${C}`)
    expect(h.loader.mock.calls[0][2]).toEqual([C, A])
    expect(res.headers.get('Content-Disposition')).toContain('201-chase-pack-sel2-')
    const wb = await read(res)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['All guards', 'Det Alpha', 'Det Charlie'])
    expect(body(wb.worksheets[0])).toHaveLength(4)
  })

  it.each([['an invalid UUID', `?det=${A},nope`], ['an empty list', '?det=']])('answers a fixed 400 for %s and loads nothing', async (_n, qs) => {
    const res = await call(qs)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('Invalid detachment selection.')
    expect(h.loader).not.toHaveBeenCalled()
  })

  it('answers 400 above the cap', async () => {
    const ids = Array.from({ length: MAX_PACK_DETACHMENTS + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect((await call(`?det=${ids.join(',')}`)).status).toBe(400)
    expect(h.loader).not.toHaveBeenCalled()
  })

  it('?types= narrows the columns on every sheet, passes the key list to the loader and drops guards left with nothing', async () => {
    const res = await call(`?types=${ALL_BUT_DRUG}&det=${A}`)
    expect(res.headers.get('Content-Disposition')).toContain('201-chase-pack-filtered-sel1-')
    expect(h.loader.mock.calls[0][1]).toEqual(ALL_BUT_DRUG.split(','))
    const wb = await read(res)
    for (const ws of wb.worksheets) {
      expect(header(ws).map(String).some((c) => c.startsWith('Drug Test'))).toBe(false)
      expect(header(ws).map(String)).toContain('NBI status')
    }
    expect(String(wb.worksheets[0].getCell('A2').value)).toMatch(/^Selected documents \(/)
    expect(body(wb.worksheets[0]).map((r) => r.getCell(2).value)).toEqual(['Alpha Guard'])   // Bravo's only gap was Drug Test
  })

  it('?minGuards= only decides which detachments get their own sheet; "All guards" keeps everyone', async () => {
    h.loader.mockImplementation(async () => {
      const g = groups([A, B])
      g[1].rows = g[1].rows.slice(0, 1)                                           // Det Bravo: one guard
      return g
    })
    const wb = await read(await call('?minGuards=2'))
    expect(wb.worksheets.map((w) => w.name)).toEqual(['All guards', 'Det Alpha'])
    expect(body(wb.worksheets[0])).toHaveLength(3)
  })

  it('sanitises and de-duplicates sheet names (forbidden characters, 31-char limit, case-insensitive clashes, "All guards")', async () => {
    h.names = {
      [A]: 'Det: North/West [Site]? *1*',
      [B]: 'Det: North/West [Site]? *1* and a very long trailing description',
      [C]: 'ALL GUARDS',
    }
    const names = (await read(await call())).worksheets.map((w) => w.name)
    expect(names[0]).toBe('All guards')
    expect(names[1]).toBe('Det NorthWest Site 1')
    expect(names[2]).toBe('Det NorthWest Site 1 and a very')
    expect(names[3]).toBe('ALL GUARDS (2)')
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length)
    for (const n of names) { expect(n.length).toBeLessThanOrEqual(31); expect(n).not.toMatch(/[\\/?*[\]:]/) }
  })

  it('neutralizes formula-looking guard and detachment names on every sheet', async () => {
    h.names = { [A]: '=HYPERLINK("http://evil.invalid","x")', [B]: 'Det Bravo', [C]: 'Det Charlie' }
    h.loader.mockImplementation(async (_t: string, _k: unknown, ids?: string[]) => {
      const g = loaded(ids)
      g[0].rows[0].guard.fullName = "=cmd|' /C calc'!A0"
      return g
    })
    const wb = await read(await call())
    const all = wb.worksheets[0]
    const first = body(all)[0]
    expect((first.getCell(1).value as string).startsWith("'")).toBe(true)         // the hostile detachment name, column A of "All guards"
    expect(first.getCell(1).numFmt).toBe('@')
    expect((first.getCell(2).value as string).startsWith("'")).toBe(true)         // the hostile guard name
    for (const ws of wb.worksheets) {
      ws.eachRow((row) => row.eachCell((cell) => {
        const v = cell.value
        expect(typeof v === 'string' && /^[=+\-@]/.test(v)).toBe(false)
      }))
    }
    // The sheet name is stripped of nothing a formula needs: '=' is legal in a name but a name is never evaluated.
    expect(wb.worksheets[1].name.length).toBeLessThanOrEqual(31)
  })

  // Owner 2026-11-12 reversed the 2026-11-11 decision: the pack lists documents only. With ?types=ALL_BUT_DRUG "Bravo Guard" (g2) has no date need:
  // his only gap was Drug Test. A copy row is the bring-original projection's line for one guard / document; none of them reach the pack.
  describe('no paper originals', () => {
    const owed = (employeeId: string, docKey: string, detachmentId: string, name = 'Bravo Guard') => ({
      employee_id: employeeId, guard_name: name, guard_code: '2001', detachment_id: detachmentId, detachment_name: 'x', doc_key: docKey,
      doc_label: docKey, record_id: `r-${employeeId}-${docKey}`, hard_receipt_id: null, lane: 'current', lane_state: 'active',
      possession: 'with_guard', deadline: 'none', promised_by: null,
    })
    const cols = (ws: ExcelJS.Worksheet) => (ws.getRow(7).values as unknown[]).slice(1).map(String)

    it('does NOT list a guard who owes only an original, nor an orphan missing from the roster read; no Bring original column', async () => {
      ;(globalThis as any).__copyRows = [owed(`${A}-g2`, 'nbi_clearance', A), owed('orphan-1', 'lesc', A, 'Yankee Orphan')]
      const wb = await read(await call(`?types=${ALL_BUT_DRUG}&det=${A}`))
      const ws = wb.getWorksheet('Det Alpha')!
      expect(body(ws).map((r) => r.getCell(1).value)).toEqual(['Alpha Guard'])
      expect(cols(ws)).not.toContain('Bring original')
      expect(cols(wb.worksheets[0])).not.toContain('Bring original')
      expect(String(wb.worksheets[0].getCell('A5').value)).toBe('1 expired · 0 never filed · 0 expiring ≤30d · 1 guard')
    })

    it('a site with no document need gets neither rows nor a sheet, and the loader is not asked to keep clean sites', async () => {
      h.loader.mockImplementation(async () => {
        const [a, b, c] = groups([A, B, C])
        b.rows = b.rows.slice(1)                                                  // Det Bravo: only g2, clean under ALL_BUT_DRUG
        c.rows = c.rows.slice(1)                                                  // Det Charlie: only g2, clean, owes an original (not listed)
        return [a, b, c]
      })
      ;(globalThis as any).__copyRows = [owed(`${C}-g2`, 'nbi_clearance', C)]
      const wb = await read(await call(`?types=${ALL_BUT_DRUG}`))
      expect(h.loader.mock.calls[0][3]).toBeUndefined()
      expect(wb.worksheets.map((w) => w.name)).toEqual(['All guards', 'Det Alpha'])
      expect(body(wb.worksheets[0]).map((r) => [r.getCell(1).value, r.getCell(2).value])).toEqual([['Det Alpha', 'Alpha Guard']])
    })

    it('?minGuards= counts date-need guards only: an owed original adds no guard to a site', async () => {
      ;(globalThis as any).__copyRows = [owed(`${A}-g2`, 'nbi_clearance', A)]
      const wb = await read(await call(`?types=${ALL_BUT_DRUG}&det=${A},${B}&minGuards=2`))
      expect(wb.worksheets.map((w) => w.name)).toEqual(['All guards'])   // Alpha: 1 guard (the date need); Bravo: none
    })
  })

  it('answers a fixed plain-text 500 on failure and leaks nothing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.loader.mockRejectedValue(new Error('secret-detail Juan Dela Cruz'))
    const res = await call()
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Type')).toContain('text/plain')
    const text = await res.text()
    expect(text).not.toContain('secret-detail')
    expect(text).not.toContain('Juan')
    err.mockRestore()
  })
})
