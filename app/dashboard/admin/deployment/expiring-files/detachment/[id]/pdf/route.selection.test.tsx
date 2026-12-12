import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ALL_BUT_DRUG, COPY_ROWS, chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'
import { readChaseMatrix } from '@/lib/doc201/__tests__/chase-pdf-matrix'
import { ChaseListTable } from '@/lib/doc201/pdf/Detachment201Pdf'
import { DOC201_GRID_KEYS, type Doc201GridKey } from '@/lib/doc201/expiry'

// The per-document selection (?types= include-list, optional `other`) reaches every part of the detachment chase PDF: the guards, each guard's
// needs, the scope label and the filename. REAL chase-list builder, REAL row mapper. Paper originals are not part of this sheet (owner 2026-11-12).
const h = vi.hoisted(() => ({ rendered: [] as any[], loaderArgs: [] as unknown[][] }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: 'Det One' }, error: null }) }) }) }),
    rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }),
  }),
}))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../../overview/queries', () => ({
  loadDetachmentDocRows: async (...a: unknown[]) => { h.loaderArgs.push(a); return chaseFixtureRows() },
}))

import { GET } from './route'

const call = (qs = '') => GET(new Request(`http://x/pdf${qs}`), { params: Promise.resolve({ id: 'd1' }) })
const pdfData = () => h.rendered[0].props.data as { rows: any[]; scopeLabel: string | null; counts: any; docKeys: Doc201GridKey[] }
const printed = (rows: any[]) => JSON.stringify(rows)

beforeEach(() => { h.rendered.length = 0; h.loaderArgs.length = 0; (globalThis as any).__copyRows = COPY_ROWS })

describe('detachment chase PDF follows the document selection', () => {
  it('no ?types= prints every document and no original mark', async () => {
    const res = await call()
    expect(res.headers.get('Content-Disposition')).toContain('201-compliance-Det-One-')
    const { rows, scopeLabel } = pdfData()
    expect(scopeLabel).toBeNull()
    expect(rows.map((r) => r.name)).toEqual(['Alpha Guard', 'Bravo Guard'])
    for (const r of rows) {
      expect(r).not.toHaveProperty('bringByKey')
      expect(r).not.toHaveProperty('otherOriginals')
    }
    expect(printed(rows).toLowerCase()).not.toContain('bring orig')
  })

  it('an excluded document appears in NO row, and a guard left with nothing is dropped', async () => {
    const res = await call(`?types=${ALL_BUT_DRUG}`)
    const { rows, scopeLabel } = pdfData()
    expect(rows.map((r) => r.name)).toEqual(['Alpha Guard'])        // Bravo's only gap was Drug Test
    expect(printed(rows)).not.toContain('Drug Test')
    expect(scopeLabel).toMatch(/^Selected documents \(/)
    expect(scopeLabel).not.toContain('Drug Test')
    expect(scopeLabel).not.toContain('Other 201 documents')
    expect(res.headers.get('Content-Disposition')).toContain('-filtered-')
    // The loader is asked for the same key list.
    expect(h.loaderArgs[0][3]).toEqual(ALL_BUT_DRUG.split(','))
  })

  it('the `other` token changes the label and the filename, and still prints no original marks', async () => {
    const res = await call(`?types=${ALL_BUT_DRUG},other`)
    const { rows, scopeLabel } = pdfData()
    expect(printed(rows)).not.toContain('Drug Test')
    expect(rows[0]).not.toHaveProperty('otherOriginals')
    expect(scopeLabel).toContain('Other 201 documents')
    expect(res.headers.get('Content-Disposition')).toContain('-filtered-')
  })

  it('prints a MATRIX: one column per selected document in grid order, each need in its own column', async () => {
    await call()
    const full = pdfData()
    expect(full.docKeys).toEqual([...DOC201_GRID_KEYS])
    const m = readChaseMatrix(ChaseListTable({ rows: full.rows, docKeys: full.docKeys }))
    expect(m.headerKeys).toEqual([...DOC201_GRID_KEYS])
    const alpha = m.rows.find((r) => r.name === 'Alpha Guard')!
    expect(alpha.cells.nbi_clearance).toBe('69d over')   // NBI lapsed 2026-09-01, the fixture's today is 2026-11-09; one line, no owed-original line
    expect(alpha.cells.drug_test).toBe('39d over')
    expect(m.rows.every((r) => Object.values(r.cells).every((c) => !c.toLowerCase().includes('bring orig')))).toBe(true)
    expect(alpha.cells.police_clearance).toBe('')             // nothing needed: blank
  })

  it('an excluded document has no column', async () => {
    await call(`?types=${ALL_BUT_DRUG}`)
    const sel = pdfData()
    expect(sel.docKeys).toEqual(ALL_BUT_DRUG.split(','))
    expect(sel.docKeys).not.toContain('drug_test')
    const m = readChaseMatrix(ChaseListTable({ rows: sel.rows, docKeys: sel.docKeys }))
    expect(m.headerKeys).toEqual(ALL_BUT_DRUG.split(','))
    expect(m.headerLabels).not.toContain('Drug Test')
    expect(m.rows).toHaveLength(1)
    expect(Object.keys(m.rows[0].cells)).not.toContain('drug_test')
    expect(m.rows[0].cells.nbi_clearance).toBe('69d over')
    expect(m.rows[0].also).toBe('')
  })

  it('keeps the Medical-only wording and filename for the preset link', async () => {
    const res = await call('?types=medical_cert,chest_xray')
    expect(pdfData().scopeLabel).toBe('Medical documents (APE, Chest PA)')
    expect(res.headers.get('Content-Disposition')).toContain('-medical-')
  })
})
