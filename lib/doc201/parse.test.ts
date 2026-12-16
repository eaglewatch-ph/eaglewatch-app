import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { parseDoc201Workbook, buildMissingColumnsMessage } from './parse'
import { Doc201ParseError } from './types'

const HEADERS = [
  'Status', 'Guard Code', 'Name', 'Position', 'Latest Detachment', 'City', 'Region', 'Payroll Batch',
  'Neuro- Psychiatric Expiration', 'Document Status',
  'Drug Test Expiration', 'Document Status',
  'NBI Expiration', 'Document Status',
  'Barangay Clearance Expiration', 'Document Status',
  'Police Clearance Expiration', 'Document Status',
]

// Takes the FULL grid (its own header row as element 0) rather than assuming
// the module-level HEADERS, so tests can vary or shuffle the header row
// itself (e.g. the optional medical columns below).
function bufFromRows(grid: unknown[][]): Buffer {
  const ws = XLSX.utils.aoa_to_sheet(grid)
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
  return XLSX.write(wb, { type: 'buffer', bookType: 'xls' })
}

describe('parseDoc201Workbook', () => {
  it('parses identity + 5 serial-date columns, maps headers by keyword', () => {
    // Neuro serial 46243=2026-08-09, Drug blank, NBI 44583=2022-01-22, Barangay "No Record", Police 45254=2023-11-24
    const buf = bufFromRows([
      HEADERS,
      ['On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala TechnoHub', 'Quezon City', 'Metro Manila', '5',
        46243, 'Expires in 1 Month', null, 'No Record', 44583, 'Expired', 'No Record', 'No Record', 45254, 'Expired'],
    ])
    const res = parseDoc201Workbook(buf)
    expect(res.totalRows).toBe(1)
    const r = res.rows[0]
    expect(r.rowIndex).toBe(1)
    expect(r.guardCode).toBe('110')
    expect(r.name).toBe('Zuvogu, Tilera G.')
    expect(r.fileStatus).toBe('On Duty')
    expect(r.expiries).toEqual({
      neuro_psych: '2026-08-09',
      drug_test: null,
      nbi_clearance: '2022-01-22',
      barangay_clearance: null, // "No Record" text in a date cell → null
      police_clearance: '2023-11-24',
      medical_cert: null,
      chest_xray: null,
      training_sbr: null,
    })
  })

  it('trims guard code and yields null for blank code', () => {
    const buf = bufFromRows([
      HEADERS,
      ['Resigned', '  ', 'No Code Person', 'Guard', 'X', 'Y', 'Z', '1', null, 'No Record', null, 'No Record', null, 'No Record', null, 'No Record', null, 'No Record'],
    ])
    const r = parseDoc201Workbook(buf).rows[0]
    expect(r.guardCode).toBeNull()
  })

  it('throws Doc201ParseError when an identity header is missing', () => {
    const bad = [...HEADERS]; bad[1] = 'GuardCodeTypo'
    const ws = XLSX.utils.aoa_to_sheet([bad, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 1, 'x', 1, 'x', 1, 'x', 1, 'x', 1, 'x']])
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xls' })
    expect(() => parseDoc201Workbook(buf)).toThrow(Doc201ParseError)
  })

  it('throws when a doc expiration column is missing', () => {
    const bad = HEADERS.filter((h) => h !== 'Barangay Clearance Expiration')
    const ws = XLSX.utils.aoa_to_sheet([bad])
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xls' })
    expect(() => parseDoc201Workbook(buf)).toThrow(/barangay/i)
  })
})

describe('APE + Chest PA columns', () => {
  const HEADERS_24 = [
    'Status', 'Guard Code', 'Name', 'Position', 'Latest Detachment', 'City', 'Region', 'Payroll Batch',
    'Security License Expiration', 'Document Status',
    'Neuro- Psychiatric Expiration', 'Document Status',
    'Drug Test Expiration', 'Document Status',
    'NBI Expiration', 'Document Status',
    'Barangay Clearance Expiration', 'Document Status',
    'Police Clearance Expiration', 'Document Status',
    'Medical Result (APE) Expiration', 'Document Status',
    'Medical Result (Chest PA) Expiration', 'Document Status',
  ]

  it('parses APE and Chest PA from the real header strings', () => {
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired',
    ]
    const res = parseDoc201Workbook(bufFromRows([HEADERS_24, row]))
    // 46302/46119 → 2026-10-07 / 2026-04-07 per XLSX.SSF.parse_date_code
    // (cross-checked with a second, independent Excel-serial formula).
    expect(res.rows[0].expiries.medical_cert).toBe('2026-10-07')
    expect(res.rows[0].expiries.chest_xray).toBe('2026-04-07')
    expect(res.absentOptionalColumns).toEqual(['training_sbr']) // this 24-column export predates the certificate column
  })

  it('matches by header NAME, not column position', () => {
    const shuffled = [
      'Status', 'Guard Code', 'Name', 'Position', 'Latest Detachment', 'City', 'Region', 'Payroll Batch',
      'Medical Result (APE) Expiration', 'Document Status',
      'Medical Result (Chest PA) Expiration', 'Document Status',
      'Security License Expiration', 'Document Status',
      'Neuro- Psychiatric Expiration', 'Document Status',
      'Drug Test Expiration', 'Document Status',
      'NBI Expiration', 'Document Status',
      'Barangay Clearance Expiration', 'Document Status',
      'Police Clearance Expiration', 'Document Status',
    ]
    const row = [
      'On Duty', '110', 'X, Y', 'Guard', 'D', 'C', 'R', '5',
      46302, 'OK', 46119, 'Expired', 47010, 'OK', 46243, 'OK', 46180, 'Expired',
      44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
    ]
    const res = parseDoc201Workbook(bufFromRows([shuffled, row]))
    expect(res.rows[0].expiries.medical_cert).toBe('2026-10-07')
    expect(res.rows[0].expiries.chest_xray).toBe('2026-04-07')
    expect(res.rows[0].expiries.neuro_psych).toBe('2026-08-09')
  })

  it('does not match "(ape)" against unrelated words containing "ape"', () => {
    const headers = [...HEADERS_24]
    headers[20] = 'Landscape Photo Expiration' // contains "ape", lacks "(ape)"
    const row = [
      'On Duty', '110', 'X, Y', 'Guard', 'D', 'C', 'R', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'OK', 46119, 'Expired',
    ]
    const res = parseDoc201Workbook(bufFromRows([headers, row]))
    expect(res.rows[0].expiries.medical_cert).toBeNull()
    expect(res.absentOptionalColumns).toContain('medical_cert')
  })

  it('a pre-August 20-column file still imports, with the medical columns null', () => {
    const headers20 = HEADERS_24.slice(0, 20)
    const row = [
      'On Duty', '110', 'X, Y', 'Guard', 'D', 'C', 'R', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
    ]
    const res = parseDoc201Workbook(bufFromRows([headers20, row]))
    expect(res.rows[0].expiries.medical_cert).toBeNull()
    expect(res.rows[0].expiries.chest_xray).toBeNull()
    expect(res.rows[0].expiries.neuro_psych).toBe('2026-08-09')
    expect(res.absentOptionalColumns.sort()).toEqual(['chest_xray', 'medical_cert', 'training_sbr'])
  })

  it('an 18-column pre-LESC file reports all four optional columns absent', () => {
    const headers18 = [
      'Status', 'Guard Code', 'Name', 'Position', 'Latest Detachment', 'City', 'Region', 'Payroll Batch',
      'Neuro- Psychiatric Expiration', 'Document Status',
      'Drug Test Expiration', 'Document Status',
      'NBI Expiration', 'Document Status',
      'Barangay Clearance Expiration', 'Document Status',
      'Police Clearance Expiration', 'Document Status',
    ]
    const row = [
      'On Duty', '110', 'X, Y', 'Guard', 'D', 'C', 'R', '5',
      46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
    ]
    const res = parseDoc201Workbook(bufFromRows([headers18, row]))
    expect(res.absentOptionalColumns.sort()).toEqual(['chest_xray', 'lesc', 'medical_cert', 'training_sbr'])
    expect(res.rows[0].licenseExpiry).toBeNull()
  })

  it('still throws when a REQUIRED column is missing', () => {
    const headers = HEADERS_24.filter((h) => h !== 'NBI Expiration')
    expect(() => parseDoc201Workbook(bufFromRows([headers, []]))).toThrow(/nbi clearance/i)
  })

  // Failure caught (allow): HR's "License Training Certificates Expiration" column is skipped, so the ninth document never fills; or the licence
  // matcher swallows it and writes a training date into employees.license_expiry_date (deny, second half).
  it('reads the training certificate column into training_sbr and never takes the licence date from it', () => {
    const withTraining = [...HEADERS_24, 'License Training Certificates Expiration', 'Document Status']
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired', 46500, 'OK',
    ]
    const res = parseDoc201Workbook(bufFromRows([withTraining, row]))
    expect(res.rows[0].expiries.training_sbr).toBe('2027-04-23') // 46500
    expect(res.rows[0].licenseExpiry).toBe('2028-09-14') // from "Security License Expiration" (47010), not 46500
    expect(res.absentOptionalColumns).toEqual([])
    // PR #237's notice lists only UNREAD date columns: once the certificate is read it stops naming it.
    expect(res.ignoredDateColumns).toEqual([])

    // Without the real security column, the training column must not fill the licence.
    const noSecurity = withTraining.filter((h) => h !== 'Security License Expiration')
    const rowNoSecurity = row.filter((_, i) => i !== 8)
    const res2 = parseDoc201Workbook(bufFromRows([noSecurity, rowNoSecurity]))
    expect(res2.rows[0].licenseExpiry).toBeNull()
    expect(res2.rows[0].expiries.training_sbr).toBe('2027-04-23')
    expect(res2.absentOptionalColumns).toEqual(['lesc'])
  })

  // Failure caught (deny): a looser matcher reads a training column that is not an expiry date (status, issue date) as the certificate expiry.
  it('does not read a "training" header without "expiration"; an unread expiry-ish training header is still named in the notice', () => {
    const headers = [...HEADERS_24, 'License Training Certificates Status', 'License Training Certificates Expiry']
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired', 'OK', 46500,
    ]
    const res = parseDoc201Workbook(bufFromRows([headers, row]))
    expect(res.rows[0].expiries.training_sbr).toBeNull()
    expect(res.absentOptionalColumns).toEqual(['training_sbr'])
    expect(res.ignoredDateColumns).toEqual(['License Training Certificates Expiry'])
  })

  // Failure caught (deny): another training expiry column (here first aid) was imported as the licence training certificate, overwriting its
  // expiry or confirming a renewal, with no unread-column notice.
  it('does not read another training expiry column as the licence training certificate', () => {
    const headers = [...HEADERS_24, 'First Aid Training Expiration']
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired', 46500,
    ]
    const res = parseDoc201Workbook(bufFromRows([headers, row]))
    expect(res.rows[0].expiries.training_sbr).toBeNull()
    expect(res.absentOptionalColumns).toEqual(['training_sbr'])
    expect(res.ignoredDateColumns).toEqual(['First Aid Training Expiration'])
  })

  // Failure caught (deny): a driver-licence training expiry sitting before (or instead of) the certificate column was read as the
  // certificate, overwriting its expiry or confirming a renewal.
  it('does not read a "licence training" expiry that is not the certificate column', () => {
    const headers = [...HEADERS_24, 'Driver License Training Expiration']
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired', 46500,
    ]
    const res = parseDoc201Workbook(bufFromRows([headers, row]))
    expect(res.rows[0].expiries.training_sbr).toBeNull()
    expect(res.absentOptionalColumns).toEqual(['training_sbr'])
    expect(res.ignoredDateColumns).toEqual(['Driver License Training Expiration'])
  })

  // Failure caught (deny): a "Previous License Training Certificates Expiration" column before the real one was the first hit, so an old
  // date overwrote the certificate expiry. Only HR's own header is read; any variant is left unread and named.
  it('reads only the exact certificate header; a variant of it is left unread and named', () => {
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired',
    ]
    const both = parseDoc201Workbook(bufFromRows([
      [...HEADERS_24, 'Previous License Training Certificates Expiration', 'License Training Certificates Expiration'],
      [...row, 44000, 46500],
    ]))
    expect(both.rows[0].expiries.training_sbr).toBe('2027-04-23') // 46500
    expect(both.absentOptionalColumns).not.toContain('training_sbr')
    expect(both.ignoredDateColumns).toEqual(['Previous License Training Certificates Expiration'])
    const alone = parseDoc201Workbook(bufFromRows([
      [...HEADERS_24, 'Previous License Training Certificates Expiration'],
      [...row, 44000],
    ]))
    expect(alone.rows[0].expiries.training_sbr).toBeNull()
    expect(alone.absentOptionalColumns).toEqual(['training_sbr'])
    expect(alone.ignoredDateColumns).toEqual(['Previous License Training Certificates Expiration'])
  })

  it('lists no ignored columns for a current export', () => {
    const row = [
      'On Duty', '110', 'Zuvogu, Tilera G.', 'Guard', 'UP-Ayala', 'Quezon City', 'Metro Manila', '5',
      47010, 'OK', 46243, 'OK', 46180, 'Expired', 44583, 'Expired', 44397, 'Expired', 45254, 'Expired',
      46302, 'Almost Expiring', 46119, 'Expired',
    ]
    expect(parseDoc201Workbook(bufFromRows([HEADERS_24, row])).ignoredDateColumns).toEqual([])
  })
})

describe('plain-words missing-column errors', () => {
  const messageOf = (grid: unknown[][]): string => {
    try { parseDoc201Workbook(bufFromRows(grid)) } catch (e) {
      expect(e).toBeInstanceOf(Doc201ParseError)
      return (e as Error).message
    }
    throw new Error('expected parse to throw')
  }

  it('one missing doc column: names it in plain words and tells the admin to ask HR', () => {
    const msg = messageOf([HEADERS.filter((h) => h !== 'Drug Test Expiration'), []])
    expect(msg).toBe(
      'This file has no Drug Test expiry column, so nothing was imported. HR’s export left it out — ' +
      'ask HR to export the 201 list again with every document column ' +
      '(Neuro-Psychiatric, Drug Test, NBI Clearance, Barangay Clearance, Police Clearance), then upload the new file.',
    )
  })

  it('two missing doc columns: names both, plural wording, one error', () => {
    const msg = messageOf([HEADERS.filter((h) => h !== 'Drug Test Expiration' && h !== 'NBI Expiration'), []])
    expect(msg).toContain('no Drug Test or NBI Clearance expiry columns')
    expect(msg).toContain('left them out')
    expect(msg).toContain('ask HR')
  })

  it('missing identity header: names it in title case and points at the guard masterlist export', () => {
    const bad = [...HEADERS]; bad[1] = 'GuardCodeTypo'
    const msg = messageOf([bad, []])
    expect(msg).toContain('no Guard Code column')
    expect(msg).toContain('does not look like the 201 list export')
    expect(msg).toContain('guard masterlist 201-expiration export')
    expect(msg).not.toContain('GuardCodeTypo')
  })

  it('several missing identity headers are all named', () => {
    const bad = HEADERS.filter((h) => h !== 'Guard Code' && h !== 'Payroll Batch')
    expect(messageOf([bad, []])).toContain('no Guard Code or Payroll Batch columns')
  })

  it('message builder is pure: three missing doc keys use a comma list', () => {
    expect(buildMissingColumnsMessage([], ['neuro_psych', 'drug_test', 'police_clearance']))
      .toContain('no Neuro-Psychiatric, Drug Test or Police Clearance expiry columns')
  })

  it('optional columns absent still parse', () => {
    const res = parseDoc201Workbook(bufFromRows([HEADERS, []]))
    expect(res.absentOptionalColumns.sort()).toEqual(['chest_xray', 'lesc', 'medical_cert', 'training_sbr'])
  })
})
