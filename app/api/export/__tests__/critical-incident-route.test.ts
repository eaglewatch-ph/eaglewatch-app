import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import ExcelJS from 'exceljs'

const h = vi.hoisted(() => ({
  saOk: true,
  view: { ok: true } as { ok: true } | { ok: false; error: string },
  inCalls: [] as string[][],
  failChunk: false,
  reverseRows: false,
  createClient: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({
  requireSaOrAdmin: vi.fn(async () => { if (!h.saOk) throw new Error('Forbidden'); return { isAdmin: true } }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(async () => h.view) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: h.createClient }))

function client() {
  return {
    from: () => {
      const q: Record<string, unknown> = {}
      let ids: string[] = []
      for (const m of ['select', 'is', 'order', 'eq']) q[m] = () => q
      q.in = (_c: string, chunk: string[]) => { ids = chunk; h.inCalls.push(chunk); return q }
      q.range = () => q
      q.then = (res: (v: unknown) => unknown) => Promise.resolve(
        h.failChunk && h.inCalls.length > 1
          ? { data: null, error: { message: 'boom' } }
          : { data: (h.reverseRows ? [...ids].reverse() : ids).map((id) => ({ id, incident_ref: id.toUpperCase(), status: 'resolved', risk_category: 'red' })), error: null },
      ).then(res)
      return q
    },
  }
}

import { GET, POST } from '../critical-incident/route'

const URL_BASE = 'http://localhost/api/export/critical-incident'
const post = (body: unknown) => POST(new NextRequest(URL_BASE, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }))

beforeEach(() => {
  h.saOk = true; h.view = { ok: true }; h.inCalls = []; h.failChunk = false; h.reverseRows = false
  h.createClient.mockReset(); h.createClient.mockResolvedValue(client())
})

describe('CI export route', () => {
  it('GET with ids (a stale tab) → 400, never an all-rows export', async () => {
    const res = await GET(new NextRequest(`${URL_BASE}?ids=a,b`))
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'This export link is out of date. Reload the page and export again.' })
    expect(h.createClient).not.toHaveBeenCalled()
  })
  it('POST: admin without reports-sa view → 403 before any client is built', async () => {
    h.view = { ok: false, error: 'Your classification does not have access to this section' }
    const res = await post({ ids: ['a'] })
    expect(res.status).toBe(403)
    expect(h.createClient).not.toHaveBeenCalled()
  })
  it('POST: not SA/admin → 403', async () => {
    h.saOk = false
    expect((await post({ ids: ['a'] })).status).toBe(403)
  })
  it('POST: bad bodies → 400', async () => {
    expect((await post({})).status).toBe(400)
    expect((await post({ ids: [1] })).status).toBe(400)
    expect((await post({ ids: [' ', ''] })).status).toBe(400)
  })
  it('POST: more than 2000 distinct ids → 413 with the count', async () => {
    const res = await post({ ids: Array.from({ length: 2001 }, (_, i) => `id${i}`) })
    expect(res.status).toBe(413)
    expect((await res.json()).error).toMatch(/2001/)
  })
  it('POST: 250 ids (old cap was 200) are all exported, de-duplicated, in chunks of 50', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `id${i}`)
    const res = await post({ ids: [...ids, 'id0', 'id1'] })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toContain('spreadsheetml')
    expect(res.headers.get('Content-Disposition')).toMatch(/filename="CI_selected_\d{4}-\d{2}-\d{2}\.xlsx"/)
    expect(h.inCalls.flat().sort()).toEqual([...ids].sort())
    expect(h.inCalls.every((c) => c.length <= 50)).toBe(true)
  })
  it('C4: rows come back in the order the ids were sent, whatever order the chunks return them in', async () => {
    h.reverseRows = true // the store answers every chunk back-to-front
    const sent = Array.from({ length: 120 }, (_, i) => `id${(i * 7) % 120}`) // a scrambled "display order" over 3 chunks
    const res = await post({ ids: sent })
    expect(res.status).toBe(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(await res.arrayBuffer())
    const ws = wb.getWorksheet('Critical Incidents')!
    const refs: string[] = []
    ws.eachRow((row, n) => { if (n > 1) refs.push(String(row.getCell(1).value)) })
    expect(refs).toEqual(sent.map((id) => id.toUpperCase()))
  })
  it('POST: a failed chunk → 500, never a partial file', async () => {
    h.failChunk = true
    const res = await post({ ids: Array.from({ length: 120 }, (_, i) => `id${i}`) })
    expect(res.status).toBe(500)
  })
})
