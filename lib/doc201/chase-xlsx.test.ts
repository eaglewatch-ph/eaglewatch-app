// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type ExcelJS from 'exceljs'
import { buildChasePackWorkbook, buildChaseWorkbook, chaseCellStatus, CHASE_XLSX_DATE_FORMAT, CHASE_XLSX_SHEET_NAME } from './chase-xlsx'
import { buildChaseListRows, chaseCountsLine, chaseListTotals } from './chase-list'
import { DOC201_GRID_KEYS, DOC201_GRID_SHORT_LABELS } from './expiry'
import { parseDocSelection } from './doc-selection'
import { buildGuardDocRows } from './portal-rows'

// The Excel status word mirrors the grid cell (GuardDocGrid's DocCellView): pending wins over the date state, an absent cell is
// "Never filed" only when the document is required, else the neutral dash.
const guard = { id: 'g', fullName: 'G', guardCode: '1', position: null, employeeType: 'guard', detachmentId: 'd', detachmentName: 'D' }

describe('chaseCellStatus', () => {
  it('maps every grid state', () => {
    const today = '2026-11-09'
    const { rows } = buildGuardDocRows(
      [guard],
      [
        { employeeId: 'g', docKey: 'nbi_clearance', expiryDate: '2026-10-01' },        // expired
        { employeeId: 'g', docKey: 'police_clearance', expiryDate: '2026-11-20' },     // expiring
        { employeeId: 'g', docKey: 'barangay_clearance', expiryDate: '2027-12-31' },   // ok
        { employeeId: 'g', docKey: 'drug_test', expiryDate: '2026-10-01', pendingRenewalId: 'p1' }, // pending beats expired
      ],
      today,
      undefined,
      { requiredKeys: ['nbi_clearance', 'police_clearance', 'barangay_clearance', 'drug_test', 'lesc'] },
    )
    const row = rows[0]
    expect(chaseCellStatus(row, 'nbi_clearance').status).toBe('Expired')
    expect(chaseCellStatus(row, 'police_clearance').status).toBe('Expiring')
    expect(chaseCellStatus(row, 'barangay_clearance').status).toBe('OK')
    expect(chaseCellStatus(row, 'drug_test').status).toBe('Renewal pending')
    expect(chaseCellStatus(row, 'lesc').status).toBe('Never filed')      // required, nothing on file
    expect(chaseCellStatus(row, 'chest_xray').status).toBe('—')           // not required here, nothing on file
  })
})

// The workbook's document columns follow the same selection, in the same DOC201_GRID_KEYS order, as the PDF matrix.
describe('buildChaseWorkbook column order', () => {
  const headerOf = (docKeys: readonly (typeof DOC201_GRID_KEYS)[number][]) => {
    const wb = buildChaseWorkbook({ detachmentName: 'D', scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys, list: [], rowsById: new Map() })
    const sheet = wb.getWorksheet(CHASE_XLSX_SHEET_NAME)!
    return (sheet.getRow(7).values as string[]).slice(1)
  }

  it('lists one status + expiry pair per document in grid order (the PDF matrix order)', () => {
    expect(headerOf(DOC201_GRID_KEYS).slice(3, 3 + DOC201_GRID_KEYS.length * 2)).toEqual(
      DOC201_GRID_KEYS.flatMap((k) => [`${DOC201_GRID_SHORT_LABELS[k]} status`, `${DOC201_GRID_SHORT_LABELS[k]} expiry`]),
    )
  })

  it('a pasted ?types= selection drops the excluded documents and keeps the order', () => {
    const sel = parseDocSelection('lesc,nbi_clearance,police_clearance')
    expect(headerOf(sel.keys).slice(3, 9)).toEqual(['NBI status', 'NBI expiry', 'Police status', 'Police expiry', 'LESC status', 'LESC expiry'])
  })
})

// The chase lists include supervisors / SAs / office staff on purpose; "Role" sits right after the name and says "Guard" for guards so the
// column filters cleanly.
describe('Role column', () => {
  const people = [
    { ...guard, id: 'a', fullName: 'Guard Gil', employeeType: 'guard' },
    { ...guard, id: 'b', fullName: 'Super Sam', employeeType: 'supervisor' },
    { ...guard, id: 'c', fullName: 'Assistant Ada', employeeType: 'sa' },
    { ...guard, id: 'd', fullName: 'Office Olga', employeeType: 'office' },
    { ...guard, id: 'e', fullName: 'Unknown Uma', employeeType: null },
  ]
  const { rows } = buildGuardDocRows(people, [], '2026-11-09')
  const list = buildChaseListRows(rows)
  const rowsById = new Map(rows.map((r) => [r.guard.id, r]))
  const docKeys = DOC201_GRID_KEYS.slice(0, 2)

  const sheetRows = (sheet: ExcelJS.Worksheet) => {
    const header = (sheet.getRow(7).values as string[]).slice(1)
    const roleCol = header.indexOf('Role') + 1
    const nameCol = header.indexOf('Guard') + 1
    const codeCol = header.indexOf('Guard code') + 1
    const out: Record<string, string> = {}
    for (let r = 8; r <= sheet.rowCount; r++) out[String(sheet.getRow(r).getCell(nameCol).value)] = String(sheet.getRow(r).getCell(roleCol).value)
    return { header, roleCol, nameCol, codeCol, out }
  }

  it('single-detachment sheet: Role is right after the name, Guard for guards, the tag label otherwise', () => {
    const wb = buildChaseWorkbook({ detachmentName: 'D', scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys, list, rowsById })
    const s = sheetRows(wb.getWorksheet(CHASE_XLSX_SHEET_NAME)!)
    expect(s.roleCol).toBe(s.nameCol + 1)
    expect(s.codeCol).toBe(s.roleCol + 1)
    expect(s.out).toEqual({
      'Guard Gil': 'Guard', 'Super Sam': 'Supervisor', 'Assistant Ada': 'SA', 'Office Olga': 'Office', 'Unknown Uma': 'Guard',
    })
  })

  it('pack workbook: both the All guards sheet (after Detachment + name) and the per-detachment sheet carry Role', () => {
    const wb = buildChasePackWorkbook({
      scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys,
      detachments: [{ detachmentName: 'Alpha', list, rowsById }],
    })
    const all = sheetRows(wb.getWorksheet('All guards')!)
    expect(all.header.slice(0, 3)).toEqual(['Detachment', 'Guard', 'Role'])
    expect(all.out['Super Sam']).toBe('Supervisor')
    const one = sheetRows(wb.getWorksheet('Alpha')!)
    expect(one.header.slice(0, 2)).toEqual(['Guard', 'Role'])
    expect(one.out['Office Olga']).toBe('Office')
  })

  it('keeps the document date cells formatted as dates after the shift', () => {
    const wb = buildChaseWorkbook({
      detachmentName: 'D', scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys: ['nbi_clearance'], list, rowsById,
    })
    const sheet = wb.getWorksheet(CHASE_XLSX_SHEET_NAME)!
    const header = (sheet.getRow(7).values as string[]).slice(1)
    const expiryCol = header.indexOf('NBI expiry') + 1
    expect(sheet.getRow(8).getCell(expiryCol).numFmt).toBe(CHASE_XLSX_DATE_FORMAT)
  })
})

// Owner 2026-11-12 reversed the 2026-11-11 decision: the workbook is the expired-only compliance list, with no originals figure or column.
describe('title counts line and columns carry no paper originals', () => {
  const people = [{ ...guard, id: 'a', fullName: 'Guard Gil' }, { ...guard, id: 'b', fullName: 'Guard Bea' }]
  const { rows } = buildGuardDocRows(people, [], '2026-11-09')
  const rowsById = new Map(rows.map((r) => [r.guard.id, r]))
  const list = buildChaseListRows(rows, undefined)

  it('the counts line is the plain chase counts, with no originals part', () => {
    const wb = buildChaseWorkbook({ detachmentName: 'D', scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys: DOC201_GRID_KEYS, list, rowsById })
    const line = String(wb.getWorksheet(CHASE_XLSX_SHEET_NAME)!.getCell('A5').value)
    expect(line).toBe(chaseCountsLine(chaseListTotals(list)))
    expect(line).not.toMatch(/original/i)
    const pack = buildChasePackWorkbook({ scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys: DOC201_GRID_KEYS, detachments: [{ detachmentName: 'D', list, rowsById }] })
    expect(String(pack.getWorksheet('All guards')!.getCell('A5').value)).not.toMatch(/original/i)
  })

  it('has no "Bring original" column on the site sheet or the pack sheets', () => {
    const wb = buildChaseWorkbook({ detachmentName: 'D', scopeLabel: null, generatedOn: 'x', dataAsOfLabel: null, docKeys: DOC201_GRID_KEYS, list, rowsById })
    const header = (wb.getWorksheet(CHASE_XLSX_SHEET_NAME)!.getRow(7).values as string[]).slice(1)
    expect(header).not.toContain('Bring original')
    expect(header[header.length - 1]).toBe('Expiring ≤30d')
  })
})
