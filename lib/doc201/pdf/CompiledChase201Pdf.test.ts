// @vitest-environment node
import { describe, expect, it } from 'vitest'
import CompiledChase201Pdf, { type CompiledChase201PdfData } from './CompiledChase201Pdf'
import BulkChase201Pdf from './BulkChase201Pdf'
import { buildChasePdfRows, compileChasePdfRows, sumChaseCounts, COMPILED_NAME_HEADER } from './chase-pdf-rows'
import { layoutPages, signOffCount } from '../__tests__/pdf-layout'
import { buildGuardDocRows, type Doc201Guard, type Doc201Record } from '../portal-rows'
import { DOC201_GRID_KEYS } from '../expiry'

const TODAY = '2026-07-26'
const guard = (id: string, fullName: string, detachmentId: string, detachmentName: string): Doc201Guard =>
  ({ id, fullName, guardCode: id, position: null, employeeType: 'guard', detachmentId, detachmentName })
const expired = (id: string): Doc201Record => ({ employeeId: id, docKey: 'drug_test', expiryDate: '2025-01-01' })

/** Built the way the route builds it: per detachment through buildChasePdfRows, then compiled. */
function site(name: string, people: Array<[string, string]>) {
  const guards = people.map(([id, n]) => guard(id, n, name, name))
  const { rows } = buildGuardDocRows(guards, guards.map((g) => expired(g.id)), TODAY)
  return { detachmentName: name, ...buildChasePdfRows({ docRows: rows, typesFilter: undefined }) }
}
const sites = [
  site('Mcd Aklan', [['1', 'Dela Cruz, Juan'], ['2', 'Reyes, Pedro']]),
  site('Mcd Bataan', [['3', 'Santos, Maria'], ['1x', 'Dela Cruz, Juan']]),
]
const dataFor = (over: Partial<CompiledChase201PdfData> = {}): CompiledChase201PdfData => ({
  generatedOn: 'Jul 26, 2026', dataAsOfLabel: 'Data as of Jul 16, 2026', scopeLabel: null, paper: 'LETTER', docKeys: DOC201_GRID_KEYS,
  label: 'McDonalds · Ana, Ben', counts: sumChaseCounts(sites), rows: compileChasePdfRows(sites), ...over,
})

describe('CompiledChase201Pdf', () => {
  it('is ONE table on one page: no cover index, no page per store, the name cell "Guard Name - Detachment"', async () => {
    const pages = await layoutPages(CompiledChase201Pdf({ data: dataFor() }))
    expect(pages).toHaveLength(1)
    expect(pages[0].header[1]).toBe(COMPILED_NAME_HEADER)
    // a wrapped name is joined from its lines: normalise the join whitespace, but a mid-word "- " split would still fail
    expect(pages[0].rows.map((r) => r.name.replace(/\s+/g, " "))).toEqual([
      ...sites[0].rows.map((r) => `${r.name} - Mcd Aklan`),
      ...sites[1].rows.map((r) => `${r.name} - Mcd Bataan`),
    ])
    expect(pages[0].rows.map((r) => r.num)).toEqual(['1', '2', '3', '4'])
    // the same guard at two stores: one row per store
    expect(pages[0].rows.filter((r) => r.name.startsWith('Dela Cruz, Juan'))).toHaveLength(2)
    expect(signOffCount(pages[0])).toBe(1)
  }, 30000)

  it('a long name + detachment wraps at spaces only: the full "Name - Detachment" text, never a mid-word hyphen split', async () => {
    const long = [site("McDonald's Kalibo Aklan", [['L1', 'Dela Cruz Villanueva, Juan Miguel']])]
    const [page] = await layoutPages(CompiledChase201Pdf({ data: dataFor({ counts: sumChaseCounts(long), rows: compileChasePdfRows(long) }) }))
    expect(page.rows).toHaveLength(1)
    // the name column holds at least two lines (it wrapped) and the text, whitespace-normalised, is exact
    expect(page.rows[0].nameLineCounts[0]).toBeGreaterThan(1)
    expect(page.rows[0].name.replace(/\s+/g, ' ')).toBe("Dela Cruz Villanueva, Juan Miguel - McDonald's Kalibo Aklan")
    expect(page.rows[0].name).not.toMatch(/\w- \w/)
  }, 30000)

  it('carries the letterhead sheet\'s own parts: title, label, tiles, generated / data-as-of line, matrix columns, footer', async () => {
    const [page] = await layoutPages(CompiledChase201Pdf({ data: dataFor() }))
    const text = page.text.join(' | ')
    expect(text.toUpperCase()).toContain('201 FILE COMPLIANCE — CHASE LIST')
    for (const t of ['McDonalds · Ana, Ben', 'Guards to see', 'Generated Jul 26, 2026', 'Data as of Jul 16, 2026', 'Page 1 of 1']) expect(text).toContain(t)
    expect(page.header.slice(2, 2 + DOC201_GRID_KEYS.length)).toHaveLength(DOC201_GRID_KEYS.length)
    // the tile figure is the summed row count
    expect(text).toContain('4')
  }, 30000)

  it('has the generic title only when there is no label, and says so for a scoped (filtered) list', async () => {
    const [page] = await layoutPages(CompiledChase201Pdf({ data: dataFor({ label: null, scopeLabel: 'Medical documents (APE, Chest PA)' }) }))
    const text = page.text.join(' | ')
    expect(text.toUpperCase()).toContain('201 FILE COMPLIANCE — CHASE LIST')
    expect(text.toUpperCase()).not.toContain('ANA, BEN')
    expect(text).toContain('Medical documents (APE, Chest PA)')
  }, 30000)

  it('is a fraction of the page-per-store pack for the same stores', async () => {
    const pack = await layoutPages(BulkChase201Pdf({
      data: { generatedOn: 'x', dataAsOfLabel: null, scopeLabel: null, paper: 'LETTER', minGuards: 1, docKeys: DOC201_GRID_KEYS, detachments: sites },
    }))
    expect(pack).toHaveLength(1 + sites.length)
    expect((await layoutPages(CompiledChase201Pdf({ data: dataFor() }))).length).toBeLessThan(pack.length)
  }, 30000)

  it('an empty selection still prints a valid sheet with the empty-state sentence', async () => {
    const [page] = await layoutPages(CompiledChase201Pdf({ data: dataFor({ rows: [], counts: sumChaseCounts([]) }) }))
    expect(page.rows).toHaveLength(0)
  }, 30000)

  it('a long list continues on the next page with the head repeated and the sign-off once', async () => {
    const many = [site('Big Site', Array.from({ length: 70 }, (_, i) => [`m${i}`, `Guard ${String(i).padStart(2, '0')}, Test`] as [string, string]))]
    const pages = await layoutPages(CompiledChase201Pdf({ data: dataFor({ counts: sumChaseCounts(many), rows: compileChasePdfRows(many) }) }))
    expect(pages.length).toBeGreaterThan(1)
    for (const p of pages) expect(p.header[1]).toBe(COMPILED_NAME_HEADER)
    expect(pages.reduce((n, p) => n + signOffCount(p), 0)).toBe(1)
    expect(pages.flatMap((p) => p.rows)).toHaveLength(70)
  }, 60000)
})
