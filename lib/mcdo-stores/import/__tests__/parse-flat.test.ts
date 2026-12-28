import { describe, it, expect } from 'vitest'
import { parseFlatStores } from '../parse-flat'

const CSV = [
  'store_code,store_name,region,pc,agency,rgm_name,rgm_contact,rgm_email,om_name,om_phone,om_email,oc_name,oc_phone,oc_email,sa_name',
  '742,Malasiqui,North,AYA,Eaglewatch,Zhovek Quvrath,9000000345,zhovek+synthetic@mcd.com.ph,Kvitho,1,s+synthetic@ph.mcd.com,Wyquen,2,a+synthetic@ph.mcd.com,Some SA',
  '771,Binalonan,North,AYA,,Tvazyk,9000001110,r+synthetic@mcd.com.ph,,,,,,,',
].join('\n')

describe('parseFlatStores', () => {
  it('maps org-chart columns and ignores agency/sa_name', () => {
    const { rows, warnings } = parseFlatStores(CSV)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({
      store_code: '742', store_name: 'Malasiqui', region: 'North', pc: 'AYA',
      rgm_name: 'Zhovek Quvrath', rgm_email: 'zhovek+synthetic@mcd.com.ph', om_email: 's+synthetic@ph.mcd.com',
    })
    expect((rows[0] as Record<string, unknown>).agency).toBeUndefined()
    expect(rows[1].om_name).toBeNull()      // blank → null
    expect(warnings).toHaveLength(0)
  })
  it('is case-insensitive on headers and warns on a row missing store_code', () => {
    const csv = 'Store_Code,STORE_NAME\n,NoCode'
    const { rows, warnings } = parseFlatStores(csv)
    expect(rows).toHaveLength(0)
    expect(warnings).toHaveLength(1)
  })
  it('surfaces a structural parse error as a warning', () => {
    const csv = 'store_code,store_name\n742,Malasiqui\n771,"Unterminated'
    const { rows, warnings } = parseFlatStores(csv)
    // The first well-formed row is still parsed…
    expect(rows.some((r) => r.store_code === '742')).toBe(true)
    // …and the malformed input surfaced at least one warning.
    expect(warnings.length).toBeGreaterThanOrEqual(1)
  })

  it('reports a missing header as an absent field', () => {
    const csv = 'store_code,store_name,rgm_name\n742,Malasiqui,Zhovek'
    const { absentFields, presenceBasis } = parseFlatStores(csv)
    expect(presenceBasis).toBe('header')
    expect(absentFields).toContain('oc_email')
    expect(absentFields).toContain('om_phone')
    expect(absentFields).not.toContain('rgm_name')
    expect(absentFields).not.toContain('store_name')
  })

  it('does NOT report a present-but-empty column as absent', () => {
    const csv = 'store_code,store_name,oc_email\n742,Malasiqui,'
    const { absentFields } = parseFlatStores(csv)
    expect(absentFields).not.toContain('oc_email')
  })

  it('never reports store_code, which is identity rather than an import field', () => {
    const csv = 'store_code,store_name\n742,Malasiqui'
    const { absentFields } = parseFlatStores(csv)
    expect(absentFields as string[]).not.toContain('store_code')
  })
})

describe('parseFlatStores headers and blank rows (#2259)', () => {
  it('reads headers written with capitals and spaces', () => {
    const r = parseFlatStores('Store Code,Store Name,Region\nA1,Foo,NCR\n')
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ store_code: 'A1', store_name: 'Foo', region: 'NCR' })
    expect(r.warnings).toHaveLength(0)
  })
  // A spreadsheet's blank rows above the table export as rows of commas; read as the header, they bring in no stores.
  it.each([
    ['only commas', ',,\r\n'],
    ['commas, spaces, tabs and nothing after a byte-order mark', '\uFEFF , ,\t\r\n\r\n,,\r\n'],
    ['quoted empty cells', '"","",""\r\n'],
  ])('reads the headers below leading rows of %s', (_, lead) => {
    const r = parseFlatStores(`${lead}Store Code,Store Name,Region\r\nA1,Foo,NCR\r\n`)
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ store_code: 'A1', store_name: 'Foo', region: 'NCR' })
    expect(r.warnings).toHaveLength(0)
  })
  it('reads the headers when the file starts with empty lines', () => {
    const r = parseFlatStores('\uFEFF\r\n  \r\nStore Code,Store Name,Region\r\nA1,Foo,NCR\r\n')
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]).toMatchObject({ store_code: 'A1', store_name: 'Foo', region: 'NCR' })
    expect(r.warnings).toHaveLength(0)
  })
  it('says once that the headers are not recognised, instead of one warning per row', () => {
    const r = parseFlatStores('Code,Name\nA1,Foo\nA2,Bar\nA3,Baz\n')
    expect(r.rows).toHaveLength(0)
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0].reason).toMatch(/Headers not recognised/)
  })
  it('ignores rows of only commas', () => {
    const r = parseFlatStores('store_code,store_name\nA1,Foo\n,\n , \n')
    expect(r.rows).toHaveLength(1)
    expect(r.warnings).toHaveLength(0)
  })
})
