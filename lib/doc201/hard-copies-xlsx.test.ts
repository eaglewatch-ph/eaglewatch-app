// @vitest-environment node
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { buildHardCopiesWorkbook, HARD_COPIES_HEADER_ROW } from './hard-copies-xlsx'
import { buildHardCopySites } from './hard-copies-rows'
import { DOC201_FULL_SELECTION } from './doc-selection'
import { DOC201_GRID_KEYS } from './expiry'
import type { CopyStatusRow } from './copy-badges'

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
const sites = buildHardCopySites({
  today: TODAY, selection: DOC201_FULL_SELECTION, employeeTypes: new Map([['g2', 'supervisor']]),
  emptySites: [{ id: 'd3', name: 'Site Three' }],
  rows: [
    row({ doc_key: 'nbi_clearance', promised_by: '2026-11-20', deadline: 'due' }),
    row({ doc_key: 'drug_test', promised_by: '2026-11-01', deadline: 'overdue' }),
    row({ doc_key: 'tin', doc_label: 'TIN' }),
    row({ employee_id: 'g2', guard_name: '=HYPERLINK("http://x")', doc_key: 'police_clearance', possession: 'with_supervisor', collected_by_name: 'Ana Sup' }),
    row({ employee_id: 'g3', guard_name: 'Dela, Gamma', doc_key: 'nbi_clearance', detachment_id: 'd2', detachment_name: 'Site Two' }),
  ],
})
const input = { scopeLabel: null as string | null, generatedOn: 'Nov 12, 2026', docKeys: DOC201_GRID_KEYS, includeOther: true, sites }
async function load(i = input) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Buffer.from(await buildHardCopiesWorkbook(i).xlsx.writeBuffer()) as never)
  return wb
}
const values = (r: ExcelJS.Row) => (r.values as unknown[]).slice(1)

describe('buildHardCopiesWorkbook', () => {
  it('a Summary sheet first, then one sheet per site in pack order (empty sites included)', async () => {
    const wb = await load()
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Site One', 'Site Two', 'Site Three'])
  })

  it('Summary = the card\'s By-detachment table + an "All detachments" row', async () => {
    const ws = (await load()).getWorksheet('Summary')!
    expect(values(ws.getRow(HARD_COPIES_HEADER_ROW))).toEqual(['Detachment', 'Hard copy missing', 'Due date set', 'Past due date', 'With supervisor', 'Guards'])
    const body: unknown[][] = []
    ws.eachRow((r, n) => { if (n > HARD_COPIES_HEADER_ROW) body.push(values(r)) })
    expect(body).toEqual([
      ['Site One', 4, 2, 1, 1, 2],
      ['Site Two', 1, 0, 0, 0, 1],
      ['Site Three', 0, 0, 0, 0, 0],
      ['All detachments', 5, 2, 1, 1, 3],
    ])
    expect(ws.autoFilter).toBeTruthy()
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: HARD_COPIES_HEADER_ROW })
  })

  it('a site sheet: Guard · Role · Guard code · status + due date per document · Other documents · Owed · Done, frozen against the identity columns', async () => {
    const ws = (await load()).getWorksheet('Site One')!
    const head = values(ws.getRow(HARD_COPIES_HEADER_ROW))
    expect(head.slice(0, 7)).toEqual(['Guard', 'Role', 'Guard code', 'Neuro-Psych status', 'Neuro-Psych due date', 'Drug Test status', 'Drug Test due date'])
    expect(head.slice(-3)).toEqual(['Other documents', 'Owed', 'Done'])
    expect(head).toHaveLength(3 + DOC201_GRID_KEYS.length * 2 + 3)
    expect(ws.views[0]).toMatchObject({ state: 'frozen', xSplit: 3, ySplit: HARD_COPIES_HEADER_ROW })
    expect(ws.autoFilter).toBeTruthy()
    expect(ws.getRow(1).getCell(1).value).toBe('201 Hard copies outstanding — Site One')
  })

  it('cells carry the card\'s status words and real date cells; the supervisor row has its role; the others column lists documents without a column', async () => {
    const ws = (await load()).getWorksheet('Site One')!
    const rows: ExcelJS.Row[] = []
    ws.eachRow((r, n) => { if (n > HARD_COPIES_HEADER_ROW) rows.push(r) })
    const [sup, cruz] = rows
    expect(sup.getCell(2).value).toBe('Supervisor')
    // =HYPERLINK(...) is neutralised by hardenWorksheet: it must not be a formula.
    expect(typeof sup.getCell(1).value).toBe('string')
    expect(String(sup.getCell(1).value)).not.toMatch(/^=/)
    const col = (k: string, part: 0 | 1) => 4 + DOC201_GRID_KEYS.indexOf(k as never) * 2 + part
    expect(sup.getCell(col('police_clearance', 0)).value).toBe('With supervisor')
    expect(sup.getCell(col('police_clearance', 1)).value).toBeNull()
    expect(cruz.getCell(col('nbi_clearance', 0)).value).toBe('Due date set')
    expect((cruz.getCell(col('nbi_clearance', 1)).value as Date).toISOString().slice(0, 10)).toBe('2026-11-20')
    expect(cruz.getCell(col('nbi_clearance', 1)).numFmt).toBe('mmm d, yyyy')
    expect(cruz.getCell(col('drug_test', 0)).value).toBe('Past due date')
    expect(cruz.getCell(col('barangay_clearance', 0)).value).toBeFalsy()
    const head = values(ws.getRow(HARD_COPIES_HEADER_ROW))
    expect(cruz.getCell(head.indexOf('Other documents') + 1).value).toBe('TIN')
    expect(cruz.getCell(head.indexOf('Owed') + 1).value).toBe(3)
    expect(cruz.getCell(head.indexOf('Done') + 1).value).toBeNull()
  })

  it('a supervisor-held original keeps its hand-over date in the due-date cell and its lateness in the status', async () => {
    const held = (over: Partial<CopyStatusRow>) => row({ possession: 'with_supervisor', collected_by_name: 'Ana Sup', ...over })
    const heldSites = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: [
        held({ doc_key: 'nbi_clearance', promised_by: '2026-11-28', deadline: 'due' }),
        held({ doc_key: 'tin', doc_label: 'TIN', promised_by: '2026-11-06', deadline: 'overdue' }),
        held({ doc_key: 'drug_test', promised_by: '2026-11-06', deadline: 'overdue' }),
      ],
    })
    const ws = (await load({ ...input, sites: heldSites })).getWorksheet('Site One')!
    const rows: ExcelJS.Row[] = []
    ws.eachRow((r, n) => { if (n > HARD_COPIES_HEADER_ROW) rows.push(r) })
    const eve = rows.find((r) => String(r.getCell(1).value).startsWith('Cruz'))!
    const head = values(ws.getRow(HARD_COPIES_HEADER_ROW))
    const nbi = head.indexOf('NBI status') + 1
    expect(eve.getCell(nbi).value).toBe('With supervisor')
    expect((eve.getCell(nbi + 1).value as Date).toISOString().slice(0, 10)).toBe('2026-11-28')
    expect(eve.getCell(head.indexOf('Drug Test status') + 1).value).toBe('With supervisor, past due')
    expect(eve.getCell(head.indexOf('Other documents') + 1).value).toBe('TIN — w/ supervisor, past due')
  })

  it('without `other` in the selection there is no Other documents column; a site that owes nothing says so', async () => {
    const wb = await load({ ...input, includeOther: false })
    expect(values(wb.getWorksheet('Site One')!.getRow(HARD_COPIES_HEADER_ROW))).not.toContain('Other documents')
    const empty = wb.getWorksheet('Site Three')!
    const texts: string[] = []
    empty.eachRow((r, n) => { if (n > HARD_COPIES_HEADER_ROW) texts.push(String(r.getCell(1).value)) })
    expect(texts).toEqual(['Nothing outstanding — HR holds the original of every document on file here.'])
  })

  it('a filtered empty site says nothing is outstanding for the selected documents', async () => {
    const wb = await load({ ...input, scopeLabel: 'Selected documents (NBI)' })
    const texts: string[] = []
    wb.getWorksheet('Site Three')!.eachRow((r, n) => { if (n > HARD_COPIES_HEADER_ROW) texts.push(String(r.getCell(1).value)) })
    expect(texts).toEqual(['Nothing outstanding for the selected documents — HR holds the original of every selected document on file here.'])
  })

  it('sheet names are legal and unique even for awkward site names', async () => {
    const odd = buildHardCopySites({
      today: TODAY, selection: DOC201_FULL_SELECTION,
      rows: [
        row({ detachment_id: 'a', detachment_name: 'Summary' }),
        row({ employee_id: 'g2', detachment_id: 'b', detachment_name: 'North/South: Gate [1]' }),
        row({ employee_id: 'g3', detachment_id: 'c', detachment_name: 'North South Gate 1' }),
      ],
    })
    const names = (await load({ ...input, sites: odd })).worksheets.map((w) => w.name)
    expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length)
    expect(names[0]).toBe('Summary')
    for (const n of names) expect(n).not.toMatch(/[\\/?*[\]:]/)
  })
})
