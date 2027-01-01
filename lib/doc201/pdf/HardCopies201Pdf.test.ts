// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import HardCopies201Pdf, { HardCopiesList201Pdf, HardCopiesPack201Pdf, type HardCopies201PdfData } from './HardCopies201Pdf'
import { layoutPages, signOffCount } from '../__tests__/pdf-layout'
import { buildHardCopySites } from '../hard-copies-rows'
import { DOC201_FULL_SELECTION } from '../doc-selection'
import { DOC201_GRID_KEYS } from '../expiry'
import type { CopyStatusRow } from '../copy-badges'

// Synthetic people and sites only.
const TODAY = '2026-11-12'
const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Cruz, Alpha', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Site One', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI Clearance', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})

const rows = [
  row({ doc_key: 'nbi_clearance', promised_by: '2026-11-20', deadline: 'due' }),
  row({ doc_key: 'drug_test', doc_label: 'Drug Test', promised_by: '2026-11-01', deadline: 'overdue' }),
  row({ doc_key: 'tin', doc_label: 'TIN' }),
  row({ employee_id: 'g2', guard_name: 'Abad, Beta', doc_key: 'police_clearance', possession: 'with_supervisor', collected_by_name: 'Ana Sup' }),
  row({ employee_id: 'g3', guard_name: 'Dela, Gamma', doc_key: 'nbi_clearance', detachment_id: 'd2', detachment_name: 'Site Two' }),
]
const sites = buildHardCopySites({ rows, today: TODAY, selection: DOC201_FULL_SELECTION, emptySites: [{ id: 'd3', name: 'Site Three' }] })
const single = (i = 0): HardCopies201PdfData => ({ generatedOn: 'Nov 12, 2026', scopeLabel: null, paper: 'LETTER', docKeys: DOC201_GRID_KEYS, site: sites[i] })
const pack = { generatedOn: 'Nov 12, 2026', scopeLabel: null, paper: 'LETTER' as const, docKeys: DOC201_GRID_KEYS, sites }

describe('HardCopies201Pdf (one site)', () => {
  it('prints the grid: # | Guard | a column per document | Owed | Done, guards A-Z, the cell text one line each', async () => {
    const [page] = await layoutPages(HardCopies201Pdf({ data: single() }))
    expect(page.header).toEqual(['#', 'Guard', 'Neuro- Psych', 'Drug Test', 'NBI', 'Barangay', 'Police', 'APE', 'Chest PA', 'Training', 'LESC', 'Owed', 'Done'])
    expect(page.rows.map((r) => r.name)).toEqual(['Abad, Beta', 'Cruz, Alpha'])
    const cruz = page.rows[1]
    const at = (k: string) => cruz.cellTexts[DOC201_GRID_KEYS.indexOf(k as never)]
    expect(at('nbi_clearance')).toEqual(['bring orig.', 'due 20 Nov'])
    expect(at('drug_test')).toEqual(['bring orig.', 'past due'])
    expect(at('police_clearance')).toEqual([])
    expect(page.rows[0].cellTexts[DOC201_GRID_KEYS.indexOf('police_clearance')]).toEqual(['bring orig.', 'w/ superv.'])
    for (const r of page.rows) for (const c of r.cellLineCounts) for (const n of c) expect(n).toBe(1)
    expect(signOffCount(page)).toBe(1)
  }, 20000)

  it('carries the card tiles, the legend, the footer, and the "Other documents" line under the guard that has one', async () => {
    const [page] = await layoutPages(HardCopies201Pdf({ data: single() }))
    const text = page.text.join(' | ')
    for (const t of ['Guards', 'Originals owed', 'Due date set', 'Past due date', 'With supervisor', 'Site One', 'Page 1 of 1', 'Other documents: TIN']) expect(text).toContain(t)
    expect(text.toUpperCase()).toContain('201 HARD COPIES OUTSTANDING')
    expect(text).not.toContain('In date')
    expect(text).not.toContain('Not filed')
    // Owner 2026-11-11: "promised" wording is retired; the legend speaks of due dates.
    expect(text).toContain('past its due date')
    expect(text.toLowerCase()).not.toContain('promis')
  }, 20000)

  it('a site with nothing outstanding still prints a valid sheet with its sign-off', async () => {
    const [page] = await layoutPages(HardCopies201Pdf({ data: single(2) }))
    expect(page.text.join(' ')).toContain('Nothing outstanding')
    expect(page.rows).toHaveLength(0)
    expect(signOffCount(page)).toBe(1)
  }, 20000)

  it('a filtered empty site says nothing is outstanding for the SELECTED documents, not that HR holds everything', async () => {
    const scoped = { ...single(2), scopeLabel: 'Selected documents (NBI)' }
    const text = (await layoutPages(HardCopies201Pdf({ data: scoped })))[0].text.join(' ')
    expect(text).toContain('Nothing outstanding for the selected documents')
    expect(text).not.toContain('every document on file')
    expect(signOffCount((await layoutPages(HardCopies201Pdf({ data: scoped })))[0])).toBe(1)
  }, 20000)

  it('a worst-case guard (every column due-dated or with a supervisor, widest month) keeps every cell line to one line', async () => {
    const wide = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: DOC201_GRID_KEYS.map((k, i) => i % 2
        ? row({ doc_key: k, possession: 'with_supervisor', collected_by_name: 'Ana Sup' })
        : row({ doc_key: k, promised_by: '2026-11-28', deadline: 'due' })),
    })
    const [page] = await layoutPages(HardCopies201Pdf({ data: { ...single(), site: wide[0] } }))
    expect(page.rows[0].cellLineCounts.flat()).toEqual(Array(18).fill(1))
  }, 20000)

  it('supervisor-held papers with a hand-over date print it, on two lines at most (every column, widest month)', async () => {
    const held = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: DOC201_GRID_KEYS.map((k, i) => row({
        doc_key: k, possession: 'with_supervisor', collected_by_name: 'Ana Sup',
        ...(i % 2 ? { promised_by: '2026-11-06', deadline: 'overdue' as const } : { promised_by: '2026-11-28', deadline: 'due' as const }),
      })),
    })
    const [page] = await layoutPages(HardCopies201Pdf({ data: { ...single(), site: held[0] } }))
    expect(page.rows[0].cellLineCounts.flat()).toEqual(Array(18).fill(1))
    const cells = page.rows[0].cellTexts.map((t) => t.join(' '))
    expect(cells.filter((t) => t.includes('w/ superv.') && t.includes('past due'))).toHaveLength(4)
    expect(cells.filter((t) => t.includes('w/ superv.') && t.includes('due 28 Nov'))).toHaveLength(5) // nine columns: even positions are due-dated
  }, 20000)

  it('a long list continues on the next page with the head repeated and the sign-off once, on the last row', async () => {
    const many = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: Array.from({ length: 60 }, (_, i) => row({ employee_id: `g${i}`, guard_name: `Guard ${String(i).padStart(2, '0')}`, guard_code: `C${i}`, promised_by: '2026-11-20', deadline: 'due' })),
    })
    const pages = await layoutPages(HardCopies201Pdf({ data: { ...single(), site: many[0] } }))
    expect(pages.length).toBeGreaterThan(1)
    for (const p of pages) expect(p.header[11]).toBe('Owed')
    expect(pages.reduce((n, p) => n + signOffCount(p), 0)).toBe(1)
    expect(pages.flatMap((p) => p.rows).map((r) => r.num)).toEqual(Array.from({ length: 60 }, (_, i) => String(i + 1)))
    expect(pages[1].text.join(' ')).toContain('Page 2 of')
  }, 30000)

  it('renders the LEGAL size and a scoped title', async () => {
    const buf = await renderToBuffer(HardCopies201Pdf({ data: { ...single(), paper: 'LEGAL', scopeLabel: 'Selected documents (NBI)' } }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)
})

describe('HardCopiesPack201Pdf (bulk)', () => {
  it('a cover with the ranked index and an "All detachments" row, then one page-run per site', async () => {
    const pages = await layoutPages(HardCopiesPack201Pdf({ data: pack }))
    expect(pages).toHaveLength(1 + 3)
    const cover = pages[0].text.join(' | ')
    for (const t of ['Pack', '3 detachments', 'Site One', 'Site Two', 'Site Three — nothing outstanding', 'All detachments']) expect(cover).toContain(t)
    expect(cover.toUpperCase()).toContain('PAST DUE')
    expect(cover).not.toContain('Page 1 of')            // no footer on the cover
    expect(pages[1].text.join(' ')).toContain('1. Site One')
    expect(pages[1].rows.map((r) => r.name)).toEqual(['Abad, Beta', 'Cruz, Alpha'])
    expect(pages[2].text.join(' ')).toContain('2. Site Two')
    expect(pages[3].text.join(' ')).toContain('Nothing outstanding')
    expect(pages[1].text.join(' ')).toContain('Site One')
  }, 30000)

  it('a filtered pack words the cover tag and the empty page by the selection', async () => {
    const pages = await layoutPages(HardCopiesPack201Pdf({ data: { ...pack, scopeLabel: 'Selected documents (NBI)' } }))
    expect(pages[0].text.join(' | ')).toContain('Site Three — nothing outstanding (selected)')
    expect(pages[3].text.join(' ')).toContain('Nothing outstanding for the selected documents')
    const none = await layoutPages(HardCopiesPack201Pdf({ data: { ...pack, sites: [], scopeLabel: 'Selected documents (NBI)' } }))
    expect(none[0].text.join(' ')).toContain('Nothing outstanding for the selected documents')
  }, 30000)

  it('with no sites at all it is still a valid document (a cover that says nothing is outstanding)', async () => {
    const pages = await layoutPages(HardCopiesPack201Pdf({ data: { ...pack, sites: [] } }))
    expect(pages).toHaveLength(1)
    expect(pages[0].text.join(' ')).toContain('Nothing outstanding')
  }, 20000)
})

describe('HardCopiesList201Pdf (compiled, ?layout=list)', () => {
  const list = { ...pack, label: 'McDonalds · Ana, Ben' }
  it('is ONE table on one page over every site: no cover, no page per site, "Guard Name - Detachment" names in site then guard order', async () => {
    const pages = await layoutPages(HardCopiesList201Pdf({ data: list }))
    expect(pages).toHaveLength(1)
    expect(pages[0].header).toEqual(['#', 'Guard - Detachment', 'Neuro- Psych', 'Drug Test', 'NBI', 'Barangay', 'Police', 'APE', 'Chest PA', 'Training', 'LESC', 'Owed', 'Done'])
    expect(pages[0].rows.map((r) => r.name)).toEqual(['Abad, Beta - Site One', 'Cruz, Alpha - Site One', 'Dela, Gamma - Site Two'])
    expect(pages[0].rows.map((r) => r.num)).toEqual(['1', '2', '3'])
    expect(signOffCount(pages[0])).toBe(1)
  }, 30000)

  it('a long name + detachment wraps at spaces only, never a mid-word hyphen split', async () => {
    const long = buildHardCopySites({ today: TODAY, selection: DOC201_FULL_SELECTION, rows: [row({ guard_name: 'Dela Cruz Villanueva, Juan Miguel', detachment_name: "McDonald's Kalibo Aklan" })] })
    const [page] = await layoutPages(HardCopiesList201Pdf({ data: { ...list, sites: long } }))
    expect(page.rows[0].nameLineCounts[0]).toBeGreaterThan(1)
    expect(page.rows[0].name.replace(/\s+/g, ' ')).toBe("Dela Cruz Villanueva, Juan Miguel - McDonald's Kalibo Aklan")
    expect(page.rows[0].name).not.toMatch(/\w- \w/)
  }, 30000)

  it('keeps the per-site grid cells, titles the sheet with the label and sums the tiles over the sites', async () => {
    const [page] = await layoutPages(HardCopiesList201Pdf({ data: list }))
    const text = page.text.join(' | ')
    expect(text.toUpperCase()).toContain('201 HARD COPIES OUTSTANDING')
    for (const t of ['McDonalds · Ana, Ben', 'Originals owed', 'Page 1 of 1', 'Other documents: TIN']) expect(text).toContain(t)
    const cruz = page.rows[1]
    expect(cruz.cellTexts[DOC201_GRID_KEYS.indexOf('nbi_clearance')]).toEqual(['bring orig.', 'due 20 Nov'])
    expect(cruz.cellTexts[DOC201_GRID_KEYS.indexOf('drug_test')]).toEqual(['bring orig.', 'past due'])
  }, 30000)

  it('nothing owed anywhere prints the empty-state sentence, worded by the selection', async () => {
    const [page] = await layoutPages(HardCopiesList201Pdf({ data: { ...list, sites: [sites[2]], scopeLabel: 'Selected documents (NBI)' } }))
    expect(page.rows).toHaveLength(0)
    expect(page.text.join(' ')).toContain('Nothing outstanding for the selected documents')
  }, 30000)

  it('has the generic title only when there is no label', async () => {
    const [page] = await layoutPages(HardCopiesList201Pdf({ data: { ...list, label: null } }))
    expect(page.text.join(' ').toUpperCase()).not.toContain('ANA, BEN')
  }, 30000)
})
