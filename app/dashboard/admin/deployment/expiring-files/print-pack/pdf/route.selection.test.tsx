import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'
import { readChaseMatrix } from '@/lib/doc201/__tests__/chase-pdf-matrix'
import { ChaseListTable } from '@/lib/doc201/pdf/Detachment201Pdf'
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'

// The bulk print pack honours the same ?types= selection as the per-detachment sheet: rows, scope label, filename (no paper originals: owner 2026-11-12).
const h = vi.hoisted(() => ({ rendered: [] as any[], loaderArgs: [] as unknown[][] }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }) }) }))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../overview/queries', () => ({
  loadAllDetachmentDocRows: async (...a: unknown[]) => { h.loaderArgs.push(a); return [{ detachmentId: 'd1', detachmentName: 'Det One', rows: chaseFixtureRows().rows }] },
}))
vi.mock('@/lib/doc201/pdf/BulkChase201Pdf', () => ({ default: () => null }))

import { GET } from './route'

const call = (qs = '') => GET(new Request(`http://x/pdf${qs}`))
const pack = () => h.rendered[0].props.data as { detachments: Array<{ rows: any[] }>; scopeLabel: string | null; docKeys: Doc201GridKey[] }

// The clock is pinned to the fixture's own "today" (2026-11-09): the day counts and the year in the file name follow it.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-09T04:00:00Z'))
  h.rendered.length = 0; h.loaderArgs.length = 0; (globalThis as any).__copyRows = COPY_ROWS
})
afterEach(() => { vi.useRealTimers() })

describe('bulk print pack follows the document selection', () => {
  it('an excluded document appears in no row; guards with nothing left are dropped', async () => {
    const res = await call(`?types=${ALL_BUT_DRUG}`)
    const rows = pack().detachments[0].rows
    expect(rows.map((r) => r.name)).toEqual(['Alpha Guard'])
    expect(JSON.stringify(rows)).not.toContain('Drug Test')
    expect(rows[0]).not.toHaveProperty('bringByKey')
    expect(rows[0]).not.toHaveProperty('otherOriginals')
    expect(pack().scopeLabel).toMatch(/^Selected documents \(/)
    expect(res.headers.get('Content-Disposition')).toContain('201-chase-pack-filtered-')
    expect(h.loaderArgs[0][1]).toEqual(ALL_BUT_DRUG.split(','))
  })

  it('`other` still prints no original marks; no ?types= keeps everything', async () => {
    await call(`?types=${ALL_BUT_DRUG},other`)
    expect(pack().detachments[0].rows[0]).not.toHaveProperty('otherOriginals')
    expect(JSON.stringify(pack().detachments[0].rows).toLowerCase()).not.toContain('bring orig')
    h.rendered.length = 0
    const res = await call()
    expect(pack().detachments[0].rows.map((r) => r.name)).toEqual(['Alpha Guard', 'Bravo Guard'])
    expect(res.headers.get('Content-Disposition')).toContain('201-chase-pack-2026')
  })
  it('prints a MATRIX: one column per selected document in grid order, each need in its own column', async () => {
    await call()
    const full = pack()
    expect(full.docKeys).toEqual([...DOC201_GRID_KEYS])
    const m = readChaseMatrix(ChaseListTable({ rows: full.detachments[0].rows, docKeys: full.docKeys }))
    expect(m.headerKeys).toEqual([...DOC201_GRID_KEYS])
    const alpha = m.rows.find((r) => r.name === 'Alpha Guard')!
    expect(alpha.cells.nbi_clearance).toBe('69d over')   // NBI lapsed 2026-09-01, the fixture's today is 2026-11-09; no owed-original line
    expect(alpha.cells.drug_test).toBe('39d over')
    expect(alpha.cells.police_clearance).toBe('')             // nothing needed: blank
  })

  it('an excluded document has no column', async () => {
    await call(`?types=${ALL_BUT_DRUG}`)
    const sel = pack()
    expect(sel.docKeys).toEqual(ALL_BUT_DRUG.split(','))
    expect(sel.docKeys).not.toContain('drug_test')
    const m = readChaseMatrix(ChaseListTable({ rows: sel.detachments[0].rows, docKeys: sel.docKeys }))
    expect(m.headerKeys).toEqual(ALL_BUT_DRUG.split(','))
    expect(m.headerLabels).not.toContain('Drug Test')
    expect(m.rows).toHaveLength(1)
    expect(Object.keys(m.rows[0].cells)).not.toContain('drug_test')
    expect(m.rows[0].cells.nbi_clearance).toBe('69d over')
    expect(m.rows[0].also).toBe('')
  })
})
