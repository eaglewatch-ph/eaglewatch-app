// Parser coverage for the security-licence (LESC) column added to the 201
// export on 2026-07-23. Built as in-memory workbooks rather than fixtures so
// the two shapes that must both work — with and without the column — are
// explicit and side by side.
import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { parseDoc201Workbook } from './parse'

const IDENTITY = ['Status', 'Guard Code', 'Name', 'Position', 'Latest Detachment', 'City', 'Region', 'Payroll Batch']
const FIVE = [
  'Neuro- Psychiatric Expiration', 'Document Status',
  'Drug Test Expiration', 'Document Status',
  'NBI Expiration', 'Document Status',
  'Barangay Clearance Expiration', 'Document Status',
  'Police Clearance Expiration', 'Document Status',
]
// 2028-09-14 and 2026-08-09 as 1900-system Excel serials (what raw:true yields).
const SERIAL_2028_09_14 = 47010
const SERIAL_2026_08_09 = 46243

function book(header: string[], row: unknown[]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet([header, row])
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })
}

const identityValues = ['On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala TechnoHub', 'Quezon City', 'Metro Manila', '5']

describe('parseDoc201Workbook — security licence column', () => {
  it('reads the licence expiry from the 2026-07-23+ layout', () => {
    // Real shape: licence pair sits FIRST in the doc block, shifting the five
    // existing columns two to the right. Header-name matching must be immune.
    const header = [...IDENTITY, 'Security License Expiration', 'Document Status', ...FIVE]
    const row = [...identityValues, SERIAL_2028_09_14, 'OK', SERIAL_2026_08_09, 'Expires in 1 Month', null, '', null, '', null, '', null, '']
    const out = parseDoc201Workbook(book(header, row))
    expect(out.rows).toHaveLength(1)
    expect(out.rows[0].licenseExpiry).toBe('2028-09-14')
    // The five must still land correctly despite the +2 shift.
    expect(out.rows[0].expiries.neuro_psych).toBe('2026-08-09')
    expect(out.rows[0].guardCode).toBe('110')
  })

  it('parses an older file with no licence column as licenceExpiry null', () => {
    const header = [...IDENTITY, ...FIVE]
    const row = [...identityValues, SERIAL_2026_08_09, 'Expires in 1 Month', null, '', null, '', null, '', null, '']
    const out = parseDoc201Workbook(book(header, row))
    expect(out.rows[0].licenseExpiry).toBeNull()
    expect(out.rows[0].expiries.neuro_psych).toBe('2026-08-09')
  })

  it('yields null for a blank licence cell ("No Record" rows)', () => {
    const header = [...IDENTITY, 'Security License Expiration', 'Document Status', ...FIVE]
    const row = [...identityValues, null, 'No Record', SERIAL_2026_08_09, '', null, '', null, '', null, '', null, '']
    const out = parseDoc201Workbook(book(header, row))
    expect(out.rows[0].licenseExpiry).toBeNull()
  })

  it('does not mistake another expiration column for the licence', () => {
    // 'Police Clearance Expiration' contains neither 'security' nor 'license'.
    const header = [...IDENTITY, ...FIVE]
    const row = [...identityValues, null, '', null, '', null, '', null, '', SERIAL_2028_09_14, '']
    const out = parseDoc201Workbook(book(header, row))
    expect(out.rows[0].licenseExpiry).toBeNull()
    expect(out.rows[0].expiries.police_clearance).toBe('2028-09-14')
  })

  it('parses medical_cert and chest_xray as null on a five-doc file (absent, not merely missing keys)', () => {
    // Same layout as the first test — licence present, but no APE/Chest PA
    // columns at all. The two medical keys must still come back null.
    const header = [...IDENTITY, 'Security License Expiration', 'Document Status', ...FIVE]
    const row = [...identityValues, SERIAL_2028_09_14, 'OK', SERIAL_2026_08_09, 'Expires in 1 Month', null, '', null, '', null, '', null, '']
    const out = parseDoc201Workbook(book(header, row))
    expect(out.rows[0].expiries.medical_cert).toBeNull()
    expect(out.rows[0].expiries.chest_xray).toBeNull()
    expect(out.absentOptionalColumns.sort()).toEqual(['chest_xray', 'medical_cert', 'training_sbr'])
  })
})
