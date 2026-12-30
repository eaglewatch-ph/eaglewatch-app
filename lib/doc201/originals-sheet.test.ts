// readOriginalsWorkbook: the browser-side reader of HR's 201 tracker sheet. Synthetic workbooks only, built here.
import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { planOriginals } from './originals-plan'
import { OriginalsSheetError, readOriginalsWorkbook } from './originals-sheet'

/** Excel serial (1900 system) of a calendar day. */
const serial = (iso: string) => (Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000

type Guard = {
  name?: string
  code?: string | number
  active?: string | number
  notes?: string
  drug?: [unknown, unknown]
  nbi?: [unknown, unknown]
  brgy?: [unknown, unknown]
  police?: [unknown, unknown]
}

/** [group name (first column of its group only), header, cell of a guard row] per column. */
function columns(g: Guard): Array<[string, string, unknown]> {
  const doc = (group: string, pair: [unknown, unknown] | undefined): Array<[string, string, unknown]> => [
    [group, 'Expiry (AUTO)', pair?.[0]],
    ['', 'ORIGINAL  Passed (date)', pair?.[1]],
  ]
  return [
    ['GUARD INFORMATION', 'Guard Name', g.name ?? 'Kilo, Alpha'],
    ['', 'Guard Code', g.code ?? 'G-1'],
    ...doc('DRUG TEST', g.drug),
    // A group whose name only CONTAINS "NBI", with the very same headers: it must never be read as NBI.
    ['COPY ON FILE - NBI', 'Expiry (AUTO)', serial('2030-01-01')],
    ['', 'ORIGINAL Passed (date)', serial('2029-01-01')],
    ['', 'NBI copy on file', 'YES'],
    ...doc('NBI CLEARANCE', g.nbi),
    ...doc('BARANGAY CLEARANCE', g.brgy),
    ...doc('POLICE CLEARANCE', g.police),
    ['OTHER', 'NOTES', g.notes],
    ['', 'active', g.active ?? 1],
  ]
}

type Opts = { shift?: number; drop?: (group: string, header: string) => boolean; toCheck?: unknown[][]; tab?: string }

function workbook(guards: Guard[], opts: Opts = {}): ArrayBuffer {
  let groupOfColumn = ''
  const keep = columns(guards[0] ?? {}).map(([group, header]) => {
    if (group) groupOfColumn = group
    return !opts.drop?.(groupOfColumn, header)
  })
  const lead = Array.from({ length: opts.shift ?? 0 }, (_, i) => i)
  const rows = [
    [...lead.map((i) => (i === 0 ? 'EXTRA' : '')), ...columns({}).filter((_, i) => keep[i]).map((c) => c[0])],
    [...lead.map((i) => `Extra ${i}`), ...columns({}).filter((_, i) => keep[i]).map((c) => c[1])],
    ...guards.map((g) => [...lead.map(() => 'x'), ...columns(g).filter((_, i) => keep[i]).map((c) => c[2])]),
  ]
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), opts.tab ?? 'A. Masterlist 201')
  if (opts.toCheck) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(opts.toCheck), 'K. To Check')
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer
}

const pair = (expiry: string, passed: string): [number, number] => [serial(expiry), serial(passed)]

describe('readOriginalsWorkbook', () => {
  const guards: Guard[] = [
    { nbi: pair('2027-03-01', '2026-03-01'), police: [serial('2027-04-01'), serial('2026-04-01') + 0.75] },
    { name: 'Lima, Bravo', code: 'G-2', active: 0 },
    { name: 'Mike, Charlie', code: 'G-3', drug: ['', 'see HR'] },
    // Employed, but HR cleared every ORIGINAL date: still covered by the sheet.
    { name: 'November, Delta', code: 'G-4' },
  ]
  const expected = [
    {
      rowNo: 3, guardCode: 'G-1', name: 'Kilo, Alpha', active: true,
      docs: [
        { key: 'nbi_clearance', expiry: '2027-03-01', passed: '2026-03-01', flags: [] },
        { key: 'police_clearance', expiry: '2027-04-01', passed: '2026-04-01', flags: [] },
      ],
      verify: [],
    },
    { rowNo: 5, guardCode: 'G-3', name: 'Mike, Charlie', active: true, docs: [{ key: 'drug_test', expiry: null, passed: null, flags: ['unreadable_date'] }], verify: [] },
    { rowNo: 6, guardCode: 'G-4', name: 'November, Delta', active: true, docs: [], verify: [] },
  ]

  it('reads employed guards and rows holding an original or a verify note, and never takes the COPY ON FILE group for NBI', async () => {
    expect(await readOriginalsWorkbook(workbook(guards))).toEqual({ rows: expected, toCheckTabFound: false, guardRows: 4 })
  })

  it('finds the columns by header when they have moved two to the right', async () => {
    expect((await readOriginalsWorkbook(workbook(guards, { shift: 2 }))).rows).toEqual(expected)
  })

  it('names every missing column instead of previewing anything', async () => {
    const buf = workbook(guards, { drop: (group, header) => header === 'NOTES' || (group === 'NBI CLEARANCE' && header.startsWith('ORIGINAL')) })
    const err = await readOriginalsWorkbook(buf).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(OriginalsSheetError)
    expect((err as Error).message).toContain('NOTES')
    expect((err as Error).message).toContain('"ORIGINAL Passed (date)" under NBI')
    expect((err as Error).message).not.toContain('under POLICE')
  })

  it('names the missing masterlist tab', async () => {
    await expect(readOriginalsWorkbook(workbook(guards, { tab: 'Sheet1' }))).rejects.toThrow('A. Masterlist')
  })

  it('reads a numeric or a text guard code as the same trimmed text', async () => {
    const nbi = pair('2027-03-01', '2026-03-01')
    const sheet = await readOriginalsWorkbook(workbook([{ code: 4071, nbi }, { code: ' 4072.0 ', nbi }]))
    expect(sheet.rows.map((r) => r.guardCode)).toEqual(['4071', '4072'])
  })

  it('flags every document named after VERIFY EXPIRY, and no other', async () => {
    const all = {
      drug: pair('2027-03-01', '2026-03-01'), nbi: pair('2027-03-01', '2026-03-01'),
      brgy: pair('2027-03-01', '2026-03-01'), police: pair('2027-03-01', '2026-03-01'),
    }
    const flagged = async (notes: string) =>
      (await readOriginalsWorkbook(workbook([{ ...all, notes }]))).rows[0].verify
    expect(await flagged('verify expiry NBI, Police')).toEqual(['nbi_clearance', 'police_clearance'])
    expect(await flagged('VERIFY EXPIRY: NBI / Brgy. Police copy is fine')).toEqual(['nbi_clearance', 'barangay_clearance'])
    expect(await flagged('VERIFY EXPIRY Barangay Clearance and Drug Test')).toEqual(['drug_test', 'barangay_clearance'])
    expect(await flagged('NBI passed; verify expiry Police')).toEqual(['police_clearance'])
    // A bare note names no document: every original on the row is held back.
    expect(await flagged('NBI - VERIFY EXPIRY')).toEqual(['drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance'])
    // One phrase names a document, the other does not: the unnamed one still holds everything back.
    expect(await flagged('VERIFY EXPIRY: NBI; Police - VERIFY EXPIRY')).toEqual(['drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance'])
  })

  it('a verify note on a row with no passed date still holds the same paper on another row', async () => {
    const { rows } = await readOriginalsWorkbook(workbook([
      { notes: 'VERIFY EXPIRY: NBI', nbi: [serial('2027-03-01'), ''] },
      { nbi: pair('2027-03-01', '2026-03-10') },
    ]))
    const plan = planOriginals({
      rows,
      employees: [{ id: 'e1', guardCode: 'G-1', previousGuardCodes: null, fullName: 'Kilo, Alpha', status: 'deployed' }],
      records: [{ employeeId: 'e1', docKey: 'nbi_clearance', expiryDate: '2027-03-01', issueDate: null, generation: 'gen-current' }],
      receipts: [],
      today: '2026-12-29',
    })
    expect(plan.toMark).toEqual([])
    expect(plan.skipped.map((i) => [i.docKey, i.reason])).toEqual([['nbi_clearance', 'verify_expiry']])
  })

  it('doubts a paper whatever its date when the To Check details hold no readable one', async () => {
    const toCheck = [
      ['Category', 'Guard code', 'Document', 'Details'],
      ['1. Original not found', 'G-1', 'NBI', 'Sheet says passed: Mar 05, 2026 but no paper'],
      ['1. Original not found', 'G-1', 'Police', 'Sheet says passed Feb 30, 2026 but no paper'],
      ['1. Original not found', 'G-1', 'Brgy', 'Sheet says passed Mar 05, 20256 but no paper'],
      // A readable date beside an unreadable one does not clear the unreadable one.
      ['1. Original not found', 'G-1', 'Drug', 'passed Jan 02, 2025, later passed 03/05/2026'],
    ]
    const dates = pair('2027-03-01', '2026-03-05')
    const sheet = await readOriginalsWorkbook(workbook([{ drug: dates, nbi: dates, brgy: dates, police: dates }], { toCheck }))
    expect(sheet.rows[0].docs.map((d) => d.flags)).toEqual([['doubted'], ['doubted'], ['doubted'], ['doubted']])
  })

  it('doubts a paper from To Check only while its date is still the sheet date', async () => {
    const nbi = pair('2027-03-01', '2026-03-05')
    const police = pair('2027-04-01', '2026-04-05')
    const toCheck = [
      ['Re-audit'],
      ['Category', 'Guard code', 'Document', 'Details'],
      ['1. Original not found', 9001, 'NBI', 'Sheet says passed Mar 05, 2026 but no paper'],
      // HR has typed a newer date since the re-audit: no longer in doubt.
      ['1. Original not found', 9001, 'Police', 'Sheet says passed Jan 02, 2025 but no paper'],
      ['2. Something else', 9001, 'Police', 'passed Apr 05, 2026'],
    ]
    const sheet = await readOriginalsWorkbook(workbook([{ code: 9001, nbi, police }], { toCheck }))
    expect(sheet.toCheckTabFound).toBe(true)
    expect(sheet.rows[0].docs.map((d) => [d.key, d.flags])).toEqual([['nbi_clearance', ['doubted']], ['police_clearance', []]])
  })
})
