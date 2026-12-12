import { describe, it, expect, beforeAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as XLSX from 'xlsx'
import { findColumnShift, normalizeStoreName, parseOrgChartXlsx } from '../parse-xlsx'
import { storeKey, IMPORT_FIELDS } from '../types'
import type { LayoutSuspectSheet, NormalizedStoreRow, ParseWarning } from '../types'

// Synthetic stand-in for the quarterly org chart: same 14 tabs, merged cells, OM/OC rows and
// quirks, real store codes and names, made-up people (see make-synthetic-org-chart.mjs).
const buf = readFileSync(resolve(__dirname, 'fixtures/synthetic-org-chart.xlsx'))
const expected = JSON.parse(
  readFileSync(resolve(__dirname, 'fixtures/expected-synthetic.json'), 'utf8'),
) as Record<string, string | null>[]

describe('parseOrgChartXlsx (synthetic May 2026 oracle)', () => {
  let rows: NormalizedStoreRow[]
  let warnings: ParseWarning[]
  let layoutSuspectSheets: LayoutSuspectSheet[]
  let heldOutKeys: string[]

  beforeAll(() => {
    // A parser throw here surfaces as one clear beforeAll failure rather than
    // four confusing "rows is not iterable" errors in each test.
    const result = parseOrgChartXlsx(buf)
    rows = result.rows
    warnings = result.warnings
    layoutSuspectSheets = result.layoutSuspectSheets
    heldOutKeys = result.heldOutKeys
  })

  // 510 May seed rows + 4 RGM rows with head-office-style @ph.mcd.com emails (055, 201, 1063, 1082)
  // that the original parser consumed as OC separators.
  it('emits exactly the 514 oracle keys', () => { expect(rows.length).toBe(514) })
  it('emits the RGM rows whose email is a head-office-style address as stores', () => {
    for (const code of ['055', '201', '1063', '1082']) {
      const r = rows.find(x => x.store_code === code)
      expect(r?.rgm_email).toMatch(/@ph\.mcd\.com$/)
    }
  })
  it('every expected key is present', () => {
    const keySet = new Set(rows.map(r => storeKey(r.store_code, r.store_name)))
    const missing = expected.map(e => storeKey(e.store_code!, e.store_name!)).filter(k => !keySet.has(k))
    expect(missing).toHaveLength(0)
  })
  it('fields match on every key', () => {
    const byKey = new Map(rows.map(r => [storeKey(r.store_code, r.store_name), r]))
    const mismatches: string[] = []
    for (const exp of expected) {
      const got = byKey.get(storeKey(exp.store_code!, exp.store_name!))
      if (!got) continue
      for (const f of IMPORT_FIELDS) {
        if (String(got[f] ?? null) !== String(exp[f] ?? null)) {
          mismatches.push(`${storeKey(exp.store_code!, exp.store_name!)}.${f}: expected ${JSON.stringify(exp[f])} got ${JSON.stringify(got[f])}`)
        }
      }
    }
    expect(mismatches).toHaveLength(0)
  })
  it('emits at least one parser warning', () => { expect(warnings.length).toBeGreaterThan(0) })

  it('flags NO tab on the synthetic May 2026 workbook', () => {
    // The guard must be invisible on good data. The threshold was calibrated
    // against the real May file, whose worst tab (CHRISTIAN) was 3.6% malformed;
    // the synthetic workbook keeps every row's shape.
    expect(layoutSuspectSheets).toEqual([])
    expect(heldOutKeys).toEqual([])
  })
})

describe('sheet-name metadata', () => {
  it('warns when a tab name does not match the RRO/PC pattern, naming the tab', () => {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([['OM ANNA'], ['1', 'Alpha', 'RGM', 'Ann', '1', 'a+synthetic@mcd.com.ph']])
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer

    const { warnings, presenceBasis, absentFields } = parseOrgChartXlsx(buf)
    const meta = warnings.find((w) => w.rowRef === 'sheet name')
    expect(meta).toBeDefined()
    expect(meta?.sheet).toBe('Sheet1')
    expect(meta?.reason).toMatch(/region or PC/i)
    expect(meta?.rescuable).toBe(false)

    // The xlsx path is positional — it can never prove a column is absent.
    expect(presenceBasis).toBe('inferred')
    expect(absentFields).toEqual([])
  })

  it('does not warn when the tab name matches', () => {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet([['OM ANNA'], ['1', 'Alpha', 'RGM', 'Ann', '1', 'a+synthetic@mcd.com.ph']])
    XLSX.utils.book_append_sheet(wb, ws, 'RRO NORTH - PC AYA')
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer

    const { warnings } = parseOrgChartXlsx(buf)
    expect(warnings.find((w) => w.rowRef === 'sheet name')).toBeUndefined()
  })
})

describe('layout-shift guard', () => {
  // Standard layout for PC AYA: contentCol 0, markerCol 2, emailCol 5.
  //   [code, name, 'RGM', rgm_name, rgm_contact, rgm_email]
  const cleanRow = (i: number) => [String(700 + i), `Store ${i}`, 'RGM', 'Ann Cruz', '09171234567', `ann${i}+synthetic@mcd.com.ph`]

  // One column INSERTED between the marker and the name. Every read to its
  // right slides one place: rgm_name<-'RGM', rgm_contact<-name, rgm_email<-phone.
  const shiftedRow = (i: number) => [String(700 + i), `Store ${i}`, 'RGM', 'INSERTED', 'Ann Cruz', '09171234567', `ann${i}+synthetic@mcd.com.ph`]

  const build = (rows: string[][]) => {
    const wb = XLSX.utils.book_new()
    const ws = XLSX.utils.aoa_to_sheet(rows)
    XLSX.utils.book_append_sheet(wb, ws, 'RRO NORTH - PC AYA')
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }

  it('withholds a sheet whose columns have shifted', () => {
    const buf = build(Array.from({ length: 6 }, (_, i) => shiftedRow(i)))
    const { rows, layoutSuspectSheets, heldOutKeys, warnings } = parseOrgChartXlsx(buf)

    expect(layoutSuspectSheets).toHaveLength(1)
    expect(layoutSuspectSheets[0]).toMatchObject({ sheet: 'RRO NORTH - PC AYA', storeCount: 6, malformed: 6 })
    // Nothing from that tab may reach the diff.
    expect(rows).toHaveLength(0)
    // …but we still know WHICH stores they were, so they can dodge closure.
    expect(heldOutKeys).toHaveLength(6)
    expect(heldOutKeys).toContain('700|store 0')
    expect(warnings.some((w) => w.rowRef === 'sheet layout' && w.rescuable === false)).toBe(true)
  })

  it('leaves a clean sheet alone', () => {
    const buf = build(Array.from({ length: 6 }, (_, i) => cleanRow(i)))
    const { rows, layoutSuspectSheets, heldOutKeys } = parseOrgChartXlsx(buf)
    expect(layoutSuspectSheets).toEqual([])
    expect(heldOutKeys).toEqual([])
    expect(rows).toHaveLength(6)
    expect(rows[0].rgm_email).toBe('ann0+synthetic@mcd.com.ph')
  })
})

describe('anchor-based column finding', () => {
  // Every per-PC layout is the SAME shape — marker is always 2 columns after the
  // store code, email always 5 — so the layouts differ only in how far the block
  // is indented. That is what makes a single leading offset recoverable.
  const storeRow = (i: number, pad: string[] = []) =>
    [...pad, String(700 + i), `Store ${i}`, 'RGM', 'Ann Cruz', '09171234567', `ann${i}+synthetic@mcd.com.ph`]

  const build = (rows: string[][], sheet = 'RRO NORTH - PC AYA') => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheet)
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }

  it('recovers stores when a column is inserted BEFORE the store code', () => {
    // PC AYA is configured contentCol=0. Two filler columns push the block right.
    const buf = build(Array.from({ length: 6 }, (_, i) => storeRow(i, ['x', 'y'])))
    const { rows, layoutSuspectSheets } = parseOrgChartXlsx(buf)
    expect(rows).toHaveLength(6)
    expect(rows[0].store_code).toBe('700')
    expect(rows[0].rgm_name).toBe('Ann Cruz')
    expect(rows[0].rgm_contact).toBe('09171234567')
    expect(rows[0].rgm_email).toBe('ann0+synthetic@mcd.com.ph')
    // Correctly read means correctly shaped — the shift guard must NOT fire.
    expect(layoutSuspectSheets).toEqual([])
  })

  it('reads an unshifted sheet exactly as before', () => {
    const buf = build(Array.from({ length: 6 }, (_, i) => storeRow(i)))
    const { rows } = parseOrgChartXlsx(buf)
    expect(rows).toHaveLength(6)
    expect(rows[0].rgm_email).toBe('ann0+synthetic@mcd.com.ph')
  })

  it('still withholds when the insertion is INSIDE the RGM block', () => {
    // A text column between the marker and the name is NOT recoverable — the
    // inserted text and a person's name are both just text. Detection wins.
    const shifted = Array.from({ length: 6 }, (_, i) =>
      [String(700 + i), `Store ${i}`, 'RGM', 'INSERTED', 'Ann Cruz', '09171234567', `ann${i}+synthetic@mcd.com.ph`])
    const { rows, layoutSuspectSheets } = parseOrgChartXlsx(build(shifted))
    expect(layoutSuspectSheets).toHaveLength(1)
    expect(rows).toHaveLength(0)
  })
})

describe('zero-store tab', () => {
  const build = (rows: string[][], sheet: string) => {
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheet)
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  }

  it('warns and names a positional tab that produced no stores', () => {
    // Well-formed tab name, but nothing on it parses as a store row.
    const buf = build([['SOME HEADER'], ['not', 'a', 'store', 'row']], 'RRO NORTH - PC AYA')
    const { rows, warnings, zeroStoreSheets } = parseOrgChartXlsx(buf)
    expect(rows).toHaveLength(0)
    expect(zeroStoreSheets).toEqual(['RRO NORTH - PC AYA'])
    const w = warnings.find((x) => x.rowRef === 'no stores')
    expect(w).toBeDefined()
    expect(w?.sheet).toBe('RRO NORTH - PC AYA')
    expect(w?.rescuable).toBe(false)
  })

  it('does NOT warn for an unmatched tab name, which already has its own warning', () => {
    const buf = build([['SOME HEADER'], ['not', 'a', 'store', 'row']], 'Cover Sheet')
    const { warnings, zeroStoreSheets } = parseOrgChartXlsx(buf)
    expect(zeroStoreSheets).toEqual([])
    expect(warnings.find((x) => x.rowRef === 'no stores')).toBeUndefined()
    // …but the sheet-name warning still fires, so the tab is not silent.
    expect(warnings.find((x) => x.rowRef === 'sheet name')).toBeDefined()
  })

  it('does not warn for a tab that produced stores', () => {
    const rows = Array.from({ length: 6 }, (_, i) =>
      [String(700 + i), `Store ${i}`, 'RGM', 'Ann Cruz', '09171234567', `ann${i}+synthetic@mcd.com.ph`])
    const { warnings, zeroStoreSheets } = parseOrgChartXlsx(build(rows, 'RRO NORTH - PC AYA'))
    expect(zeroStoreSheets).toEqual([])
    expect(warnings.find((x) => x.rowRef === 'no stores')).toBeUndefined()
  })

  it('flags NO zero-store tab on the synthetic May 2026 workbook', () => {
    // The warning now covers every layout, so the header-anchored CARLO and JEQ
    // tabs must each produce stores or this fires on a good file.
    const result = parseOrgChartXlsx(buf)
    expect(result.zeroStoreSheets).toEqual([])
  })
})

describe('synthetic fixture integrity', () => {
  const grid = (b: Buffer) => {
    const wb = XLSX.read(b, { type: 'buffer' })
    return wb.SheetNames.map((name) => ({
      name,
      ref: wb.Sheets[name]['!ref'],
      cells: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, blankrows: false, defval: '', raw: false }),
    }))
  }

  it('is exactly what make-synthetic-org-chart.mjs builds from org-chart-structure.json', async () => {
    // Guards against a hand-edited workbook (the way a real contact would sneak back
    // in) and against the structure file drifting from the committed binary.
    const { buildWorkbookBuffer } = await import('./fixtures/make-synthetic-org-chart.mjs')
    expect(grid(buildWorkbookBuffer())).toEqual(grid(buf))
  })

  it('holds only reserved synthetic phone numbers (0900 000 xxxx)', () => {
    const phones = expected.flatMap((r) => [r.om_phone, r.oc_phone, r.rgm_contact]).filter((p): p is string => !!p)
    expect(phones.length).toBeGreaterThan(1000)
    const offenders = phones.filter((p) => !p.replace(/\D/g, '').replace(/^0/, '').startsWith('9000'))
    // Count only: if one ever fails, the log must not echo the offending numbers.
    expect(offenders.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// Sept 2026 layouts: dispatch by CONTENT, anchored header rows, new OC format.
// Every grid below is synthetic (fake names, 0900 000 xxxx phones).
// ---------------------------------------------------------------------------

const buildBook = (rows: string[][], sheet: string) => {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), sheet)
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

describe('layout dispatch by content (not by PC name)', () => {
  const jeqHeader = ['REST#', 'STORE NAME', 'RGM', 'CONTACT#', 'EMAIL ADD']
  const carloHeader = ['Store #', 'STORE', 'NAME', 'CP #', 'EMAIL ADD']
  const store = (i: number) => [String(300 + i), `Plaza ${i}`, `Rgm Person${i}`, '0900 000 0010', `rgm${i}+synthetic@mcd.com.ph`]

  it('reads a JEQ-style header layout on a tab that is NOT named JEQ (PC IVAN)', () => {
    const rows = [
      ['OM ZANE SAMPLE'],
      ['0900 000 0001'],
      ['zane+synthetic@ph.mcd.com'],
      jeqHeader,
      ['Olive Sample', '', 'Territory', '0900 000 0002', 'olive+synthetic@ph.mcd.com'],
      store(0), store(1), store(2),
    ]
    const { rows: out, zeroStoreSheets, layoutSuspectSheets } = parseOrgChartXlsx(buildBook(rows, 'RRO SOUTH - PC IVAN'))
    expect(out.map((r) => r.store_code)).toEqual(['300', '301', '302'])
    expect(out[0]).toMatchObject({
      pc: 'IVAN', region: 'SOUTH', om_name: 'ZANE SAMPLE', om_phone: '09000000001', om_email: 'zane+synthetic@ph.mcd.com',
      oc_name: 'Olive Sample', oc_phone: '09000000002', oc_email: 'olive+synthetic@ph.mcd.com',
      rgm_name: 'Rgm Person0', rgm_contact: '09000000010', rgm_email: 'rgm0+synthetic@mcd.com.ph',
    })
    expect(zeroStoreSheets).toEqual([])
    expect(layoutSuspectSheets).toEqual([])
  })

  it('reads an ARIES-positional layout on a tab named JEQ (no header row)', () => {
    // col0 DT/IS/blank, col1 running number, col2 code, col3 name, col4 RGM, col5 rgm name, col6 contact, col7 email
    const aries = (i: number) => [i === 1 ? 'DT' : '', String(i + 1), String(400 + i), `Mall ${i}`, 'RGM', `Rgm Person${i}`, '0900 000 0011', `rgm${i}+synthetic@mcd.com.ph`]
    const rows = [
      ['', '', 'OM ZANE SAMPLE'],
      ['', '', '0900 000 0001'],
      ['', '', 'Olive Sample (Contact: 0900 000 0002 olive+synthetic@ph.mcd.com)'],
      aries(0), aries(1), aries(2),
    ]
    const { rows: out, zeroStoreSheets } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC JEQ'))
    expect(out.map((r) => r.store_code)).toEqual(['400', '401', '402'])
    expect(out[0]).toMatchObject({
      pc: 'JEQ', om_name: 'ZANE SAMPLE', oc_name: 'Olive Sample', oc_phone: '09000000002',
      rgm_name: 'Rgm Person0', rgm_contact: '09000000011', rgm_email: 'rgm0+synthetic@mcd.com.ph',
    })
    expect(zeroStoreSheets).toEqual([])
  })

  it('findColumnShift recovers the ARIES offset (+2) for the default layout', () => {
    const layout = { contentCol: 0, markerCol: 2, emailCol: 5, runningNumCol: null }
    const grid = Array.from({ length: 4 }, (_, i) => {
      const row = ['', String(i), String(400 + i), 'Mall', 'RGM', 'Rgm', '0900 000 0011', 'r+synthetic@mcd.com.ph']
      while (row.length < 16) row.push('')
      return row
    })
    expect(findColumnShift(grid, layout)).toBe(2)
  })

  it('anchors CARLO on the detected header row: header at row 3, first OC row at row 4 is used', () => {
    const rows = [
      ['OM ZANE SAMPLE'],
      ['0900 000 0001'],
      ['zane+synthetic@ph.mcd.com'],
      carloHeader,
      ['OC', '', 'Olive Sample', '0900 000 0002', 'olive+synthetic@ph.mcd.com'],
      store(0), store(1),
      ['OC', '', 'Pat Sample', '0900 000 0003', 'pat+synthetic@ph.mcd.com'],
      store(2),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC CARLO'))
    expect(out.map((r) => [r.store_code, r.oc_name])).toEqual([
      ['300', 'Olive Sample'], ['301', 'Olive Sample'], ['302', 'Pat Sample'],
    ])
    expect(out[0]).toMatchObject({ om_name: 'ZANE SAMPLE', om_phone: '09000000001', om_email: 'zane+synthetic@ph.mcd.com' })
  })

  it('anchors JEQ-style on the detected header row when it sits at row 3', () => {
    const rows = [
      ['OM ZANE SAMPLE'], ['0900 000 0001'], ['zane+synthetic@ph.mcd.com'],
      jeqHeader,
      ['Olive Sample', '', 'Territory', '0900 000 0002', 'olive+synthetic@ph.mcd.com'],
      store(0),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC JEQ'))
    expect(out).toHaveLength(1)
    expect(out[0].oc_name).toBe('Olive Sample')
  })

  it('still reads a header at row 4 (May layout) with the OM block above it', () => {
    const rows = [
      ['OM ZANE SAMPLE'], ['0900 000 0001'], ['zane+synthetic@ph.mcd.com'], ['REGION NORTH'],
      carloHeader,
      ['OC', '', 'Olive Sample', '0900 000 0002', 'olive+synthetic@ph.mcd.com'],
      store(0),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC CARLO'))
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ om_name: 'ZANE SAMPLE', oc_name: 'Olive Sample' })
  })

  it('uses the default positional layout for an unknown PC', () => {
    const rows = Array.from({ length: 3 }, (_, i) => [String(500 + i), `Store ${i}`, 'RGM', 'Ann Cruz', '09000000012', `a${i}+synthetic@mcd.com.ph`])
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC NEWGUY'))
    expect(out).toHaveLength(3)
  })
})

describe('zero-store warning covers every layout', () => {
  it.each([
    ['JEQ-style header', 'RRO NORTH - PC JEQ', ['REST#', 'STORE NAME', 'RGM', 'CONTACT#', 'EMAIL ADD']],
    ['CARLO-style header', 'RRO NORTH - PC CARLO', ['Store #', 'STORE', 'NAME', 'CP #', 'EMAIL ADD']],
  ])('warns for a %s tab with no stores', (_label, sheet, header) => {
    const { zeroStoreSheets, warnings } = parseOrgChartXlsx(buildBook([['OM ZANE SAMPLE'], header, ['TOTAL', '', '', '', '']], sheet))
    expect(zeroStoreSheets).toEqual([sheet])
    expect(warnings.find((w) => w.rowRef === 'no stores')?.sheet).toBe(sheet)
  })
})

describe('shape guard covers the header-anchored layouts too', () => {
  // The CARLO/JEQ readers find the header ROW but read their cells at fixed offsets, so an
  // inserted column shifts them exactly like a positional tab — the guard must apply.
  it.each([
    ['JEQ-style header', 'RRO NORTH - PC JEQ', ['REST#', 'STORE NAME', 'Position', 'RGM', 'CONTACT#', 'EMAIL ADD']],
    ['CARLO-style header', 'RRO NORTH - PC CARLO', ['Store #', 'STORE', 'Position', 'NAME', 'CP #', 'EMAIL ADD']],
  ])('a %s tab with an inserted column is withheld, not imported as clean changes', (_label, sheet, header) => {
    const store = (i: number) => [String(300 + i), `Plaza ${i}`, 'RGM', `Rgm Person${i}`, '0900 000 0010', `rgm${i}+synthetic@mcd.com.ph`]
    const rows = [['OM ZANE SAMPLE'], header, ...Array.from({ length: 6 }, (_, i) => store(i))]
    const { rows: out, layoutSuspectSheets, heldOutKeys } = parseOrgChartXlsx(buildBook(rows, sheet))
    expect(layoutSuspectSheets).toHaveLength(1)
    expect(layoutSuspectSheets[0]).toMatchObject({ sheet, storeCount: 6, malformed: 6 })
    expect(out).toEqual([])
    expect(heldOutKeys).toHaveLength(6)
  })

  it('a well-formed header tab is not flagged', () => {
    const header = ['REST#', 'STORE NAME', 'RGM', 'CONTACT#', 'EMAIL ADD']
    const store = (i: number) => [String(300 + i), `Plaza ${i}`, `Rgm Person${i}`, '0900 000 0010', `rgm${i}+synthetic@mcd.com.ph`]
    const rows = [['OM ZANE SAMPLE'], header, ...Array.from({ length: 6 }, (_, i) => store(i))]
    const { rows: out, layoutSuspectSheets } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC JEQ'))
    expect(layoutSuspectSheets).toEqual([])
    expect(out).toHaveLength(6)
  })
})

describe('real store rows are not OC separators', () => {
  const ocText = 'Olive Sample (Contact: 0900 000 0002 olive+synthetic@ph.mcd.com)'
  const row = (code: string, email: string) => [code, `Store ${code}`, 'RGM', 'Ann Cruz', '09000000003', email]

  it('emits a numeric-code row with an RGM marker even when its email is @ph.mcd.com', () => {
    const rows = [
      ['OM ANNA SAMPLE'], [ocText],
      row('700', 'a700+synthetic@mcd.com.ph'), row('701', 'rgm701+synthetic@ph.mcd.com'), row('702', 'a702+synthetic@mcd.com.ph'),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC AYA'))
    expect(out.map((r) => r.store_code)).toEqual(['700', '701', '702'])
    expect(out[1].rgm_email).toBe('rgm701+synthetic@ph.mcd.com')
    // The head-office-style address must not replace the OC context.
    expect(out[2]).toMatchObject({ oc_name: 'Olive Sample', oc_email: 'olive+synthetic@ph.mcd.com' })
  })

  it('still treats a numeric-code row WITHOUT an RGM marker that carries @ph.mcd.com as an OC separator', () => {
    // PARITZ layout: contentCol 1, marker 3, email 6; the OC name sits in col 0.
    const paritz = (code: string) => ['', code, `Store ${code}`, 'RGM', 'Ann Cruz', '09000000003', `a${code}+synthetic@mcd.com.ph`]
    const rows = [
      ['', 'OM ANNA SAMPLE'],
      paritz('700'),
      ['Pat Sample', '055', '', '', '', '0900 000 0009', 'pat+synthetic@ph.mcd.com'],
      paritz('701'),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC PARITZ'))
    expect(out.map((r) => r.store_code)).toEqual(['700', '701'])
    expect(out[1]).toMatchObject({ oc_name: 'Pat Sample', oc_phone: '09000000009', oc_email: 'pat+synthetic@ph.mcd.com' })
  })
})

describe('Operations Consultant row format (KELLY, Sept 2026)', () => {
  // KELLY layout: running number col 0, code col 1, name col 2, marker col 3, email col 6.
  const header = ['#', 'Store Name', 'Store Name', 'Position', 'RGM Name', 'Contact Number']
  const store = (n: number, code: string) => [String(n), code, `Store ${code}`, 'RGM', 'Ann Cruz', '09000000006', `a${code}+synthetic@mcd.com.ph`]
  const oc = (label: string) => ['', label, '', '', '', '0900 000 0005', 'emilio+synthetic@ph.mcd.com']

  it.each([
    ['Emilio Example - Operations Consultant'],
    ['Emilio Example - operations consultant'],
    ['Emilio Example - OC'],
  ])('extracts the OC from "%s" (before the first store and between patches)', (label) => {
    const rows = [
      ['', 'OM ZANE SAMPLE'], ['', 'zane+synthetic@ph.mcd.com'], header,
      oc(label), store(1, '800'), store(2, '801'),
      ['', 'Pat Sample - Operations Consultant', '', '', '', '0900-000-0007', 'pat+synthetic@ph.mcd.com'],
      store(3, '802'),
    ]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC KELLY'))
    expect(out.map((r) => [r.store_code, r.oc_name, r.oc_phone, r.oc_email])).toEqual([
      ['800', 'Emilio Example', '09000000005', 'emilio+synthetic@ph.mcd.com'],
      ['801', 'Emilio Example', '09000000005', 'emilio+synthetic@ph.mcd.com'],
      ['802', 'Pat Sample', '09000000007', 'pat+synthetic@ph.mcd.com'],
    ])
    // The OC's address must not be mistaken for the OM's.
    expect(out[0].om_email).toBe('zane+synthetic@ph.mcd.com')
    // Nor its phone: this grid has no OM phone row, so om_phone stays empty for every store.
    expect(out.map((r) => r.om_phone)).toEqual([null, null, null])
  })
})

describe('normalizeStoreName', () => {
  it.each([
    ["McDonald's Store 453", 'Store 453'],
    ['McDonalds Store 453', 'Store 453'],
    ["MCDONALD'S Store 453", 'Store 453'],
    ['McDonald’s Store 453', 'Store 453'],
    ['Binangonan (OIC)', 'Binangonan'],
    ["McDonald's  Binangonan   (oic) ", 'Binangonan'],
    ['Lipa   Ayala', 'Lipa Ayala'],
    ['Store 271', 'Store 271'],
    ['Mall (IS)', 'Mall (IS)'],
    ['SM Mall (JV)', 'SM Mall (JV)'],
    ['Robinsons (Mall)', 'Robinsons (Mall)'],
    ['McDonalds Row Plaza', 'Row Plaza'],
    ['Mcdonaldson Plaza', 'Mcdonaldson Plaza'],
  ])('%s -> %s', (input, expectedName) => {
    expect(normalizeStoreName(input)).toBe(expectedName)
  })

  const rowsFor = (header: string[] | null) => {
    const stores = [
      ["McDonald's Alpha", 'RGM'], ['Binangonan (OIC)', 'RGM'], ['Gamma  Hub', 'RGM'],
    ]
    return { header, stores }
  }

  it('is applied by the positional parser', () => {
    const { stores } = rowsFor(null)
    const rows = stores.map(([name], i) => [String(600 + i), name, 'RGM', 'Ann', '09000000003', `a${i}+synthetic@mcd.com.ph`])
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, 'RRO NORTH - PC AYA'))
    expect(out.map((r) => r.store_name)).toEqual(['Alpha', 'Binangonan', 'Gamma Hub'])
  })

  it.each([
    ['CARLO', ['Store #', 'STORE', 'NAME', 'CP #', 'EMAIL ADD']],
    ['JEQ', ['REST#', 'STORE NAME', 'RGM', 'CONTACT#', 'EMAIL ADD']],
  ])('is applied by the %s-style parser', (pc, header) => {
    const { stores } = rowsFor(null)
    const rows = [['OM ZANE SAMPLE'], header, ...stores.map(([name], i) => [String(600 + i), name, 'Ann', '09000000003', `a${i}+synthetic@mcd.com.ph`])]
    const { rows: out } = parseOrgChartXlsx(buildBook(rows, `RRO NORTH - PC ${pc}`))
    expect(out.map((r) => r.store_name)).toEqual(['Alpha', 'Binangonan', 'Gamma Hub'])
  })
})

describe('OM name extraction (Sept 2026 top-of-tab rows)', () => {
  const kellyHeader = ['#', 'Store Name', 'Store Name', 'Position', 'RGM Name', 'Contact Number']
  const kellyStore = ['1', '800', 'Store 800', 'RGM', 'Ann Cruz', '09000000006', 'a800+synthetic@mcd.com.ph']
  const jeqHeader = ['REST#', 'STORE NAME', 'RGM', 'CONTACT#', 'EMAIL ADD']
  const carloHeader = ['Store #', 'STORE', 'NAME', 'CP #', 'EMAIL ADD']
  const headerStore = ['300', 'Plaza 0', 'Rgm Person0', '0900 000 0010', 'rgm0+synthetic@mcd.com.ph']

  // Every layout: where the content column sits and how to finish the tab.
  const layouts: [string, string, (top: string[]) => string[][]][] = [
    ['standard (KELLY)', 'RRO SOUTH - PC KELLY', (top) => [...top.map((t) => ['', t]), kellyHeader, kellyStore]],
    ['CARLO', 'RRO SOUTH - PC CARLO', (top) => [...top.map((t) => [t]), carloHeader, headerStore]],
    ['JEQ-style', 'RRO SOUTH - PC JEQ', (top) => [...top.map((t) => [t]), jeqHeader, headerStore]],
  ]
  const omOf = (sheet: string, rows: string[][]) => parseOrgChartXlsx(buildBook(rows, sheet)).rows[0].om_name

  describe.each(layouts)('%s', (_label, sheet, build) => {
    it.each([
      [['RRO VISMIN+', 'OM JUNAE EXAMPLE'], 'JUNAE EXAMPLE'],
      [['RRO ZHEVEX +', 'OM JUNAE EXAMPLE'], 'JUNAE EXAMPLE'],
      [['PROFIT CENTER SOUTH+', 'VISMIN+', 'OM JUNAE EXAMPLE'], 'JUNAE EXAMPLE'],
      [['RRO NORTH LUZON REGION', 'OM - Henry C. Example'], 'Henry C. Example'],
      [['RRO NORTH LUZON REGION', 'OM -Eric Example'], 'Eric Example'],
      [['RRO SOUTH REGION', 'OM: Kelly Example -'], 'Kelly Example'],
    ])('prefers the explicit OM row: %j -> %s', (top, name) => {
      expect(omOf(sheet, build(top))).toBe(name)
    })

    it('keeps the explicit OM row even when a name-like row precedes it', () => {
      expect(omOf(sheet, build(['Some Other Person', 'OM KELLY EXAMPLE']))).toBe('KELLY EXAMPLE')
    })

    it('without an OM row, falls back to the first name-like cell, skipping labels, phones and emails', () => {
      const top = ['RRO VISMIN+', 'VISMIN+', 'PROFIT CENTER SOUTH+', 'RRO SOUTH REGION',
        '0900 000 0001', 'zane+synthetic@ph.mcd.com', '- ZANE SAMPLE']
      expect(omOf(sheet, build(top))).toBe('ZANE SAMPLE')
    })

    it('does not mistake a company-style word starting with OM for an OM row', () => {
      expect(omOf(sheet, build(['OMAR EXAMPLE']))).toBe('OMAR EXAMPLE')
    })
  })

  it('never takes a header row as the OM name (KELLY: header sits in the OM block)', () => {
    const rows = [['', 'RRO SOUTH REGION'], ['', 'zane+synthetic@ph.mcd.com'], ['', '0900 000 0001'], kellyHeader, kellyStore]
    // No OM row and no name-like cell: null, not "Store Name".
    expect(omOf('RRO SOUTH - PC KELLY', rows)).toBeNull()
  })

  it('KELLY tab with OM row, email, phone then the header reads the OM, not "Store Name"', () => {
    const rows = [
      ['', 'RRO SOUTH REGION'], ['', 'OM KELLY EXAMPLE'], ['', 'kelly+synthetic@ph.mcd.com'], ['', '0900 000 0001'],
      kellyHeader, kellyStore,
    ]
    const out = parseOrgChartXlsx(buildBook(rows, 'RRO SOUTH - PC KELLY')).rows[0]
    expect(out).toMatchObject({ om_name: 'KELLY EXAMPLE', om_phone: '09000000001', om_email: 'kelly+synthetic@ph.mcd.com' })
  })
})

describe('OM name extraction: KELLY top rows sit in col 0, store codes in col 1', () => {
  const header = ['#', 'Store Name', 'Store Name', 'Position', 'RGM Name', 'Contact Number']
  const ocRow = ['', 'Emilio Example - Operations Consultant', '', '', '', '0900 000 0005', 'emilio+synthetic@ph.mcd.com']
  const store = (n: number, code: string) => [String(n), code, `Store ${code}`, 'RGM', 'Ann Cruz', '09000000006', `a${code}+synthetic@mcd.com.ph`]
  const parse = (top: string[][]) =>
    parseOrgChartXlsx(buildBook([...top, header, ocRow, store(1, '800'), store(2, '801')], 'RRO SOUTH - PC KELLY')).rows

  it('finds the OM row in col 0 and never takes the OC row for the OM', () => {
    const rows = parse([
      ['RRO SOUTH REGION'], ['OM KELLY EXAMPLE'], ['kelly+synthetic@ph.mcd.com'], ['0900 000 0001'],
    ])
    expect(rows.map((r) => r.om_name)).toEqual(['KELLY EXAMPLE', 'KELLY EXAMPLE'])
    expect(rows[0]).toMatchObject({ oc_name: 'Emilio Example', om_email: 'kelly+synthetic@ph.mcd.com', om_phone: '09000000001' })
  })

  it('ignores an email whose local part starts with "om" when looking for the OM row', () => {
    const rows = parse([['RRO SOUTH REGION'], ['om.kelly+synthetic@ph.mcd.com'], ['OM KELLY EXAMPLE']])
    expect(rows[0].om_name).toBe('KELLY EXAMPLE')
  })

  it.each([
    ['Emilio Example - Operations Consultant'],
    ['Emilio Example - OC'],
    ['Olive Sample (Contact: 0900 000 0002 olive+synthetic@ph.mcd.com)'],
  ])('fallback skips the OC-style row "%s"', (oc) => {
    const grid = [['', 'RRO SOUTH REGION'], ['', oc], ['', 'ZANE SAMPLE'], header, store(1, '800')]
    expect(parseOrgChartXlsx(buildBook(grid, 'RRO SOUTH - PC KELLY')).rows[0].om_name).toBe('ZANE SAMPLE')
  })

  it('leaves om_name null when only OC rows and labels are present', () => {
    expect(parse([['RRO SOUTH REGION']])[0].om_name).toBeNull()
  })
})
