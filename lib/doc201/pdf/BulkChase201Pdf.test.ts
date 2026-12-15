// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import { PDFDocument } from 'pdf-lib'
import BulkChase201Pdf, { bulkStyles, COVER_RANK_W, COVER_NUM_W, COVER_NUM_COLS, type BulkChase201PdfData } from './BulkChase201Pdf'
import { PDF_PAGE_PADDING_X, PDF_USABLE_W } from './Detachment201Pdf'
import { buildChasePdfRows } from './chase-pdf-rows'
import { layoutPages, signOffCount } from '../__tests__/pdf-layout'
import { DOC201_FULL_SELECTION, makeDocSelection, selectionDocKeys } from '../doc-selection'
import { PAPER_WIDTH_PT } from './paper'
import { buildGuardDocRows, type Doc201Guard, type Doc201Record } from '../portal-rows'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS } from '../expiry'
import { packScopeLine } from './pack-scope'

const TODAY = '2026-07-26'

function guard(id: string, fullName: string, detachmentId: string, detachmentName: string): Doc201Guard {
  return { id, fullName, guardCode: id, position: null, employeeType: 'guard', detachmentId, detachmentName }
}

/** Build a detachment entry the way the print-pack route does, so the test
 *  exercises the real loader→chase-list→PDF shape rather than a hand-written
 *  literal that can drift from it. */
function pack(
  name: string,
  guards: Doc201Guard[],
  records: Doc201Record[],
  docKeys?: readonly (typeof DOC201_GRID_KEYS)[number][],
) {
  const { rows } = buildGuardDocRows(guards, records, TODAY, undefined, { requiredKeys: docKeys })
  const selection = docKeys ? makeDocSelection(docKeys, false) : DOC201_FULL_SELECTION
  const built = buildChasePdfRows({ docRows: rows, typesFilter: docKeys ? selectionDocKeys(selection) : undefined })
  return { detachmentName: name, counts: built.counts, rows: built.rows }
}

const techno = [
  guard('12345', 'Dela Cruz, Juan', 'd1', 'UP-Ayala TechnoHub'),
  guard('54321', 'Reyes, Pedro', 'd1', 'UP-Ayala TechnoHub'),
  // Zero-record guard: structurally impossible to reach this PDF before PR 3.
  guard('99999', 'Santos, Maria', 'd1', 'UP-Ayala TechnoHub'),
]
const technoRecords: Doc201Record[] = [
  { employeeId: '12345', docKey: 'drug_test', expiryDate: '2025-01-01' },
  { employeeId: '12345', docKey: 'nbi_clearance', expiryDate: '2024-12-01' },
  { employeeId: '12345', docKey: 'police_clearance', expiryDate: '2027-01-01' },
  { employeeId: '54321', docKey: 'neuro_psych', expiryDate: '2026-08-01' },
]

const data: BulkChase201PdfData = {
  generatedOn: TODAY,
  dataAsOfLabel: 'Data as of Jul 16, 2026',
  scopeLabel: null,
  paper: 'LETTER',
  minGuards: 1,
  docKeys: DOC201_GRID_KEYS,
  detachments: [
    pack('UP-Ayala TechnoHub', techno, technoRecords),
    pack('Unassigned', [guard('u1', 'Bautista, Ana', '', 'Unassigned')], [
      { employeeId: 'u1', docKey: 'drug_test', expiryDate: '2026-01-01' },
    ]),
  ],
}

describe('BulkChase201Pdf', () => {
  it('renders a multi-detachment pack (cover + per-detachment pages)', async () => {
    const buf = await renderToBuffer(BulkChase201Pdf({ data }))
    expect(buf.length).toBeGreaterThan(1000)
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders with zero detachments without throwing', async () => {
    const buf = await renderToBuffer(BulkChase201Pdf({ data: { ...data, detachments: [] } }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('renders with a scopeLabel and a medical-only row set', async () => {
    const medical: BulkChase201PdfData = {
      ...data,
      scopeLabel: 'Medical documents (APE, Chest PA)',
      docKeys: ['medical_cert', 'chest_xray'],
      detachments: [pack('UP-Ayala TechnoHub', techno, technoRecords, ['medical_cert', 'chest_xray'])],
    }
    const buf = await renderToBuffer(BulkChase201Pdf({ data: medical }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 20000)

  it('carries the zero-record guard into the pack', () => {
    const names = data.detachments[0].rows.map((r) => r.name)
    expect(names).toContain('Santos, Maria')
    // …and counts them: 8 required docs, nothing on file.
    expect(data.detachments[0].counts.missingDocs).toBeGreaterThanOrEqual(8)
  })

  it('lists each guard exactly once per detachment page', () => {
    // The route split printed a guard once per route they had a problem on —
    // measured 3,141 printed rows for 1,763 real guards org-wide. One row per
    // guard is the invariant that replaced it, so assert it directly.
    const [site] = data.detachments
    const names = site.rows.map((r) => r.name)
    expect(new Set(names).size).toBe(names.length)
    expect(site.counts.guards).toBe(names.length)
  })

  it('prints page-runs only for sites at or above the threshold, but indexes them all', async () => {
    // The contract: scoping changes which sites get a PAGE, never which sites
    // the operator is told about. A scoped pack with sites missing from the
    // cover would quietly stop them being chased at all.
    const many = [1, 2, 3, 4, 5, 6].map((n) =>
      pack(
        `Site ${n}`,
        Array.from({ length: n }, (_, i) => guard(`s${n}-${i}`, `Guard ${n}-${i}`, `d${n}`, `Site ${n}`)),
        Array.from({ length: n }, (_, i) => ({
          employeeId: `s${n}-${i}`,
          docKey: 'nbi_clearance' as const,
          expiryDate: '2024-01-01',
        })),
      ),
    )
    // pack() derives counts.guards from the real chase list — assert the
    // fixture actually says what the threshold is about to key on.
    expect(many.map((d) => d.counts.guards)).toEqual([1, 2, 3, 4, 5, 6])

    const scoped = await renderToBuffer(
      BulkChase201Pdf({ data: { ...data, detachments: many, minGuards: 5 } }),
    )
    const unscoped = await renderToBuffer(
      BulkChase201Pdf({ data: { ...data, detachments: many, minGuards: 1 } }),
    )
    expect(scoped.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(scoped.length).toBeLessThan(unscoped.length)

    // Byte length alone is a weak assertion — pin the real page counts.
    // Unscoped = 1 cover + 6 body pages = 7. Scoped at minGuards=5 = 1 cover
    // + 2 body pages (Sites 5 and 6) = 3.
    const scopedDoc = await PDFDocument.load(scoped)
    const unscopedDoc = await PDFDocument.load(unscoped)
    expect(unscopedDoc.getPageCount()).toBe(7)
    expect(scopedDoc.getPageCount()).toBe(3)
  }, 40000)

  it('states the scope on the cover when scoped, and stays silent when not', () => {
    expect(packScopeLine(2, 6, 5)).toContain('2 of 6')
    expect(packScopeLine(6, 6, 1)).toBeNull()
  })
})

describe('bulk pack page box', () => {
  it("shares the body sheet's padding so the shared table cannot overflow", () => {
    // BulkChase201Pdf renders Detachment201Pdf's ChaseListTable, which is
    // PDF_USABLE_W wide. If the pack's own horizontal padding drifts from the
    // sheet's, the table is silently COMPRESSED on every page of a several-
    // hundred-page bundle (flexShrink defaults to 1, not clipped) — a valid
    // PDF, no error, no failing test. This assertion is the only thing
    // standing between that and production.
    //
    // Read off the APPLIED style (bulkStyles.page.paddingHorizontal), not a
    // re-declared or aliased copy: a re-hardcoded literal in the stylesheet
    // must fail this test even if some exported constant elsewhere still
    // says the right number.
    expect(bulkStyles.page.paddingHorizontal).toBe(PDF_PAGE_PADDING_X)
    expect(PAPER_WIDTH_PT - (bulkStyles.page.paddingHorizontal as number) * 2).toBe(PDF_USABLE_W)
  })
})

describe('page geometry (proves data.paper actually reaches every <Page>)', () => {
  // Both <Page> elements — the cover and each per-detachment body page — take
  // size={data.paper} independently. A magic-bytes-only render check cannot
  // catch the prop being dropped at either call site; real page height can.
  // LETTER is 612x792, LEGAL is 612x1008 (see lib/doc201/pdf/paper.ts).
  it('renders LETTER: cover and body page both come out 792pt tall', async () => {
    const buf = await renderToBuffer(BulkChase201Pdf({ data: { ...data, paper: 'LETTER' } }))
    const doc = await PDFDocument.load(buf)
    expect(doc.getPage(0).getHeight()).toBe(792) // cover
    expect(doc.getPage(1).getHeight()).toBe(792) // first detachment's body page
  }, 20000)

  it('renders LEGAL: cover and body page both come out 1008pt tall', async () => {
    const buf = await renderToBuffer(BulkChase201Pdf({ data: { ...data, paper: 'LEGAL' } }))
    const doc = await PDFDocument.load(buf)
    expect(doc.getPage(0).getHeight()).toBe(1008) // cover
    expect(doc.getPage(1).getHeight()).toBe(1008) // first detachment's body page
  }, 20000)
})

describe('pack cover, per-site sign-off and the shared footer (rendered)', () => {
  const site = (name: string, n: number) =>
    pack(
      name,
      Array.from({ length: n }, (_, i) => guard(`${name}-${i}`, `Guard ${name} ${i}`, 'd', name)),
      Array.from({ length: n }, (_, i) => ({ employeeId: `${name}-${i}`, docKey: 'nbi_clearance' as const, expiryDate: '2024-01-01' })),
    )
  // Three sites: A is short, B runs past one page, C is two guards.
  const three: BulkChase201PdfData = { ...data, detachments: [site('Alpha Site', 3), site('Bravo Site', 45), site('Charlie Site', 2)] }

  it('the cover has no footer; every site page has its own site name left and Page n of N right', async () => {
    const pages = await layoutPages(BulkChase201Pdf({ data: three }))
    const N = pages.length
    expect(N).toBe(1 + 1 + 2 + 1)
    expect(pages[0].text.some((t) => /^Page \d+ of \d+$/.test(t))).toBe(false)
    const siteOf = ['Alpha Site', 'Bravo Site', 'Bravo Site', 'Charlie Site']
    pages.slice(1).forEach((p, i) => {
      expect(p.text.at(-1)).toBe(`Page ${i + 2} of ${N}`)
      expect(p.text.at(-2)).toBe(siteOf[i])
    })
  }, 60000)

  it('every site ends with exactly one sign-off, next to its last guard (the multi-page site too)', async () => {
    const pages = await layoutPages(BulkChase201Pdf({ data: three }))
    expect(signOffCount(pages[0])).toBe(0)
    expect(pages.slice(1).map(signOffCount)).toEqual([1, 0, 1, 1])
    for (const i of [1, 3, 4]) expect(pages[i].rows.at(-1)!.hasSignOff).toBe(true)
  }, 60000)

  // Owner 2026-11-12 reversed the 2026-11-11 decision: the compliance pack carries no paper originals anywhere.
  it('the cover says "Not filed" (never "never filed") and has no originals total or Originals column', async () => {
    const [cover] = await layoutPages(BulkChase201Pdf({ data: three }))
    const all = cover.text.join(' | ')
    expect(all).toMatch(/not filed/i)
    expect(all).not.toMatch(/never filed/i)
    expect(all).not.toMatch(/original/i)
    expect(three.detachments.every((d) => !('originalsOutstanding' in d.counts))).toBe(true)
  }, 60000)

  it('each site page opens with its four stat boxes and the "Not filed" wording, and no cell says "bring orig."', async () => {
    const pages = await layoutPages(BulkChase201Pdf({ data: three }))
    expect(pages[4].text).toEqual(expect.arrayContaining(['Guards to see', 'Guards w/ expired', 'Not filed', 'Expiring ≤30d']))
    expect(pages[4].text.join(' ')).not.toMatch(/never filed|original|bring orig/i)
    expect(pages[4].rows.map((r) => r.cellTexts[2])).toEqual([['937d over'], ['937d over']])
    expect(pages[4].rows.map((r) => r.cellTexts[0])).toEqual([['Not filed'], ['Not filed']])
    for (const p of pages) expect(p.text.join(' ').toLowerCase()).not.toContain('bring orig')
  }, 60000)

  it('numbers the guards from 1 on every site (a site that runs onto a second page keeps counting), and every table heads #, Guard, documents, In date, Done', async () => {
    const pages = await layoutPages(BulkChase201Pdf({ data: three }))
    const nums = pages.slice(1).map((p) => p.rows.map((r) => r.num))
    const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i))
    expect(nums[0]).toEqual(['1', '2', '3'])                                                     // Alpha
    expect([...nums[1], ...nums[2]]).toEqual(range(1, 45))                                       // Bravo: one run across its two pages
    expect(nums[1].length).toBeGreaterThan(0)
    expect(nums[3]).toEqual(['1', '2'])                                                          // Charlie restarts
    const header = ['#', 'Guard', ...DOC201_GRID_KEYS.map((k) => DOC201_GRID_SHORT_LABELS[k].replace('-', '- ')), 'In date', 'Done']   // a hyphenated label breaks after its hyphen: two laid-out lines
    for (const p of pages.slice(1)) expect(p.header).toEqual(header)
    expect(pages[0].header).toEqual([])                                                          // the cover index is not a chase table
  }, 60000)

  it('a site with nothing to chase still prints its page, with the sign-off', async () => {
    const empty = { detachmentName: 'Clean Site', counts: { expiredDocs: 0, expiringDocs: 0, missingDocs: 0, guards: 0, expiredGuards: 0, missingGuards: 0, expiringGuards: 0 }, rows: [] }
    const pages = await layoutPages(BulkChase201Pdf({ data: { ...data, detachments: [empty], minGuards: 0 } }))
    expect(pages).toHaveLength(2)
    expect(signOffCount(pages[1])).toBe(1)
  }, 30000)
})

describe('cover index widths', () => {
  it('leaves the flexed Detachment column a usable share of the page', () => {
    const nameShare = PDF_USABLE_W - COVER_RANK_W - COVER_NUM_W * COVER_NUM_COLS
    expect(COVER_NUM_COLS).toBe(4)
    expect(nameShare).toBe(288)
    expect(nameShare).toBeGreaterThan(150)
  })
})
