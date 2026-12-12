import { describe, it, expect } from 'vitest'
import * as XLSX from 'xlsx'
import { FORMAT_VERSION } from '../desc-sig'
import { parseCellDay, parseCellTime, reduceWorkbook } from '../reduce-workbook'

// Synthetic McDo-shaped workbook. Never a real McDo export.
const NARRATIVE_SENTINEL = 'SYNTHETIC-OTHER-AGENCY-NARRATIVE'
const HEADERS = [
  'ID',
  'STORE NUMBER',
  'DATE REPORTED',
  'When did it happened or Kailan nangyari ang insidente?',
  'TYPE OF CODE BLUE',
  'TYPE OF CODE RED',
  'TYPE OF CODE ORANGE',
  'TYPE OF CODE GREEN',
  'NAME OF THE STORE MANAGER OR SECURITY AGENCY REPORTING THIS INCIDENT',
  'WHAT HAPPENED',
  'WHO WAS INVOLVED',
]

type Cell = string | number
const resp = (o: {
  id: Cell; store: Cell; reported: Cell; when: Cell; blue?: string; red?: string; orange?: string; green?: string
  agency?: string; what?: string; who?: string
}): Cell[] => [
  o.id, o.store, o.reported, o.when, o.blue ?? '', o.red ?? '', o.orange ?? '', o.green ?? '',
  o.agency ?? 'EAGLEWATCH', o.what ?? NARRATIVE_SENTINEL, o.who ?? NARRATIVE_SENTINEL,
]

function xlsxBuf(aoa: Cell[][]): ArrayBuffer {
  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1')
  const b = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
}

function csvBuf(aoa: Cell[][], bom = true): ArrayBuffer {
  const esc = (c: Cell) => {
    const s = String(c)
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const text = (bom ? '﻿' : '') + aoa.map((r) => r.map(esc).join(',')).join('\r\n')
  const u8 = new TextEncoder().encode(text)
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer
}

describe('reduceWorkbook', () => {
  it('keeps only the matching fields and a fingerprint, and drops every narrative column', async () => {
    const buf = xlsxBuf([HEADERS, resp({ id: 1, store: '00123', reported: '2026-11-04', when: '2026-11-03', red: 'Theft' })])
    const out = await reduceWorkbook(buf, 'responses.xlsx')
    expect(out.totalRows).toBe(1)
    expect(out.rows).toEqual([
      {
        responseId: '1', storeNumber: '123', dateReported: '2026-11-04', whenDate: '2026-11-03', mcdoType: 'Theft', agency: 'EAGLEWATCH',
        whenTime: null, descSig: null, descNums: null, numsOverflow: false, descFormat: null,
      },
    ])
    expect(Object.keys(out.rows[0]).sort()).toEqual(
      ['agency', 'dateReported', 'descFormat', 'descNums', 'descSig', 'mcdoType', 'numsOverflow', 'responseId', 'storeNumber', 'whenDate', 'whenTime'],
    )
    // no "How did it happen" column in this file: the description measurement is unavailable, not zero
    expect(out.descAvailable).toBe(false)
    expect(JSON.stringify(out)).not.toContain(NARRATIVE_SENTINEL)
  })

  it('finds headers with doubled spaces and different case', async () => {
    const headers = [...HEADERS]
    headers[1] = 'store  number'
    headers[2] = 'Date   Reported'
    headers[3] = 'WHEN DID IT  HAPPENED OR KAILAN NANGYARI ANG INSIDENTE?'
    headers[5] = 'type of  code red'
    const out = await reduceWorkbook(xlsxBuf([headers, resp({ id: 7, store: 45, reported: '2026-11-04', when: '2026-11-04', red: 'Robbery' })]), 'a.xlsx')
    expect(out.rows[0]).toMatchObject({ responseId: '7', storeNumber: '45', dateReported: '2026-11-04', mcdoType: 'Robbery' })
  })

  it('parses Excel serial dates (45965 is 2025-11-04), also with a time fraction', async () => {
    const out = await reduceWorkbook(
      xlsxBuf([HEADERS, resp({ id: 1, store: 5, reported: 45965, when: 45965.8333, blue: 'Fire' })]),
      'a.xlsx',
    )
    expect(out.rows[0].dateReported).toBe('2025-11-04')
    expect(out.rows[0].whenDate).toBe('2025-11-04')
  })

  it('parses serials that arrive as text in a CSV', async () => {
    const out = await reduceWorkbook(csvBuf([HEADERS, resp({ id: 1, store: 5, reported: '45965', when: '45965', blue: 'Fire' })]), 'a.csv')
    expect(out.rows[0].dateReported).toBe('2025-11-04')
    expect(out.rows[0].whenDate).toBe('2025-11-04')
  })

  it('reads the date out of "When" text and plain dates alike', async () => {
    const out = await reduceWorkbook(
      xlsxBuf([
        HEADERS,
        resp({ id: 1, store: 5, reported: '11/4/2026', when: 'November 3, 2026 8:15 PM — near the counter', red: 'Theft' }),
        resp({ id: 2, store: 5, reported: '2026-11-04 09:00', when: '2026-11-03', red: 'Theft' }),
        resp({ id: 3, store: 5, reported: '4 November 2026', when: 'Nov 3 2026', red: 'Theft' }),
        resp({ id: 4, store: 5, reported: '25/12/2026', when: 'not a date', red: 'Theft' }),
      ]),
      'a.xlsx',
    )
    expect(out.rows.map((r) => [r.dateReported, r.whenDate])).toEqual([
      ['2026-11-04', '2026-11-03'],
      ['2026-11-04', '2026-11-03'],
      ['2026-11-04', '2026-11-03'],
      ['2026-12-25', null],
    ])
  })

  it('reads the CSV export (UTF-8 BOM, quoted multi-line narratives) and drops them', async () => {
    const buf = csvBuf([
      HEADERS,
      resp({ id: 11, store: '0045', reported: '2026-11-04', when: '2026-11-03', orange: 'Alarm', what: `line one\n"quoted", ${NARRATIVE_SENTINEL}` }),
      resp({ id: 12, store: '46', reported: '2026-11-04', when: '2026-11-04', green: 'Lost Item', agency: 'GRANDEUR' }),
    ])
    const out = await reduceWorkbook(buf, 'McDo Responses.csv')
    expect(out.totalRows).toBe(2)
    expect(out.rows.map((r) => [r.responseId, r.storeNumber, r.mcdoType, r.agency])).toEqual([
      ['11', '45', 'Alarm', 'EAGLEWATCH'],
      ['12', '46', 'Lost Item', 'GRANDEUR'],
    ])
    expect(JSON.stringify(out)).not.toContain(NARRATIVE_SENTINEL)
  })

  it('takes the type from whichever TYPE OF CODE column is filled; two filled → null with a warning', async () => {
    const out = await reduceWorkbook(
      xlsxBuf([
        HEADERS,
        resp({ id: 1, store: 5, reported: '2026-11-04', when: '2026-11-04', green: 'Lost Item' }),
        resp({ id: 2, store: 5, reported: '2026-11-04', when: '2026-11-04', red: 'Theft', blue: 'Fire' }),
        resp({ id: 3, store: 5, reported: '2026-11-04', when: '2026-11-04' }),
      ]),
      'a.xlsx',
    )
    expect(out.rows.map((r) => r.mcdoType)).toEqual(['Lost Item', null, null])
    expect(out.warnings.join(' ')).toMatch(/more than one/i)
  })

  it('skips rows without a response id (with a warning) and ignores blank rows', async () => {
    const out = await reduceWorkbook(
      xlsxBuf([
        HEADERS,
        resp({ id: '', store: 5, reported: '2026-11-04', when: '2026-11-04', red: 'Theft' }),
        resp({ id: 9, store: 5, reported: '2026-11-04', when: '2026-11-04', red: 'Theft' }),
      ]),
      'a.xlsx',
    )
    expect(out.rows.map((r) => r.responseId)).toEqual(['9'])
    expect(out.warnings.join(' ')).toMatch(/no response id/i)
  })

  it('refuses a file that lacks the key columns', async () => {
    await expect(reduceWorkbook(xlsxBuf([['Name', 'Qty'], ['a', 1]]), 'a.xlsx')).rejects.toThrow(/responses export/i)
  })

  describe('description fingerprint (#2387)', () => {
    const H2 = [...HEADERS.slice(0, 9), 'What happened or bakit nangyari?', 'How did it happen or paano nangyari?']
    const row = (o: { id: Cell; agency?: string; what?: string; how?: string; when?: Cell }): Cell[] => [
      o.id, '101', '2026-11-04', o.when ?? 'November 3, 2026 7:30 PM', '', 'Theft', '', '', o.agency ?? 'EAGLEWATCH',
      o.what ?? 'Guard saw the CCTV camera 2 at the cashier area not recording since 7:30 PM', o.how ?? 'Store manager informed and the technician was called to check the unit',
    ]

    it('fingerprints only EAGLEWATCH rows: hashes and numbers, never text, and nothing for another agency', async () => {
      const out = await reduceWorkbook(xlsxBuf([H2, row({ id: 1 }), row({ id: 2, agency: 'GRANDEUR', what: NARRATIVE_SENTINEL + ' other agency text words here again and more' })]), 'a.xlsx')
      expect(out.descAvailable).toBe(true)
      const [ours, other] = out.rows
      expect(ours.descSig!.length).toBeGreaterThan(5)
      expect(ours.descNums).toEqual(['19:30', '2'])
      expect(ours.descFormat).toBe(FORMAT_VERSION)
      expect(ours.whenTime).toBe('19:30')
      expect(other).toMatchObject({ descSig: null, descNums: null, descFormat: null, whenTime: null, numsOverflow: false })
      expect(JSON.stringify(out)).not.toContain(NARRATIVE_SENTINEL)
      expect(JSON.stringify(out)).not.toMatch(/cashier|technician/i)
    })

    it('an unusable description gives an empty signature, not a missing one', async () => {
      const out = await reduceWorkbook(xlsxBuf([H2, row({ id: 1, what: 'N/A', how: 'N/A' })]), 'a.xlsx')
      expect(out.rows[0].descSig).toEqual([])
    })

    it('gives the same fingerprint whatever timezone the browser runs in', async () => {
      const buf = xlsxBuf([H2, row({ id: 1, when: 45965.8333 })])
      const before = process.env.TZ
      const results: string[] = []
      try {
        for (const tz of ['Pacific/Kiritimati', 'America/Los_Angeles', 'Asia/Manila']) {
          process.env.TZ = tz
          const out = await reduceWorkbook(buf, 'a.xlsx')
          results.push(JSON.stringify(out.rows))
        }
      } finally {
        if (before === undefined) delete process.env.TZ
        else process.env.TZ = before
      }
      expect(new Set(results).size).toBe(1)
      expect(JSON.parse(results[0])[0]).toMatchObject({ dateReported: '2026-11-04', whenDate: '2025-11-04', whenTime: '20:00' })
    })
  })

  describe('day and time cells', () => {
    it('reads a slash date as m/d unless the first part is above 12, so 3/4 is March 4 and 13/4 is April 13', () => {
      expect(parseCellDay('3/4/2026')).toBe('2026-03-04')
      expect(parseCellDay('13/4/2026')).toBe('2026-04-13')
      expect(parseCellDay('4/13/2026')).toBe('2026-04-13')
    })
    it('reads the clock of a When cell without any timezone conversion', () => {
      expect(parseCellTime('November 3, 2026 8:15 PM')).toBe('20:15')
      expect(parseCellTime('11/3/2026 20:15')).toBe('20:15')
      expect(parseCellTime('12:05 AM')).toBe('00:05')
      expect(parseCellTime(45965)).toBeNull()
      expect(parseCellTime(45965.5)).toBe('12:00')
      expect(parseCellTime('2026-11-03')).toBeNull()
    })
  })
})
