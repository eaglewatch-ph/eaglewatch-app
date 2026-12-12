// Fixture test for the Daily Report sheet parser.
//
// The point of these assertions is to guard the DATE-ALIGNMENT and ROW-MAPPING
// logic, not the encoder's arithmetic. So every expected figure below is
// recomputed here from the raw CSV by a DIFFERENT route than the parser takes:
//
//   * the parser resolves months by day-number rollover; the test instead
//     derives how many columns Jan 2 – Apr 30 must span by counting weekdays
//     on the calendar, and takes that many encoded columns off the front. If
//     the rollover ever slipped a column, the two disagree.
//   * the parser keys rows by index (with a label assertion); the test finds
//     the same rows by scanning for their label text. If ROW_MAP drifted onto
//     a neighbouring row, the sums disagree.
//
// Fixture: scripts/fixtures/daily-report-sheet-2026.csv (committed).

import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  parseCsv,
  parseSheet,
  parseLateSheet,
  resolveDateColumns,
  ROW_MAP,
  FIRST_DAY,
  LAST_DAY,
} from '../generate-sheet-stats-backfill.mjs'

const CSV = fs.readFileSync(
  path.join(process.cwd(), 'scripts/fixtures/daily-report-sheet-2026.csv'),
  'utf8',
)
const GRID: string[][] = parseCsv(CSV)
const FIRST_DATA_COL = 5

/** Weekdays between two dates inclusive — the calendar-side count of how many
 *  columns the sheet must have encoded, derived without touching the sheet. */
function weekdaysBetween(from: string, to: string): number {
  let n = 0
  for (let d = new Date(`${from}T12:00:00Z`); d <= new Date(`${to}T12:00:00Z`);
       d.setUTCDate(d.getUTCDate() + 1)) {
    const dow = d.getUTCDay()
    if (dow !== 0 && dow !== 6) n++
  }
  return n
}

const JAN_APR_COLUMN_COUNT = weekdaysBetween(FIRST_DAY, LAST_DAY)

/** The first N columns that carry a Date value — independent of any month
 *  arithmetic. Valid only because the sheet has no gap before 2026-04-30. */
function firstEncodedColumns(n: number): number[] {
  const dateRow = GRID[3]
  const cols: number[] = []
  for (let c = FIRST_DATA_COL; c < dateRow.length && cols.length < n; c++) {
    if ((dateRow[c] ?? '').trim() !== '') cols.push(c)
  }
  return cols
}

/** Locate a row by its label cells, so the test never reuses ROW_MAP's index. */
function rowIndexByLabels(labels: string[], after = 5): number {
  for (let r = after; r < GRID.length; r++) {
    const got = GRID[r].slice(0, FIRST_DATA_COL).map((s) => (s ?? '').trim()).filter(Boolean)
    if (got.length === labels.length && got.every((v, i) => v === labels[i])) return r
  }
  throw new Error(`No row with labels ${JSON.stringify(labels)}`)
}

/** Sum a located row over the Jan–Apr columns, skipping blanks and #REF!. */
function sumRowOverJanApr(labels: string[], after = 5): number {
  const r = rowIndexByLabels(labels, after)
  const cols = firstEncodedColumns(JAN_APR_COLUMN_COUNT)
  let total = 0
  for (const c of cols) {
    const raw = (GRID[r][c] ?? '').trim()
    if (raw === '' || raw === '#REF!') continue
    const v = Number(raw)
    if (Number.isFinite(v)) total += v
  }
  return total
}

/** Sum the parser's output for one metric+dim. */
function parsedSum(rows: Array<{ metric_key: string; dim: string; value: number }>,
                   metric: string, dim: string): number {
  return rows.filter((r) => r.metric_key === metric && r.dim === dim)
    .reduce((a, r) => a + r.value, 0)
}

describe('resolveDateColumns', () => {
  const cols = resolveDateColumns(GRID)

  it('starts on Friday 2 Jan 2026, the first encoded day', () => {
    expect(cols[0].day).toBe('2026-01-02')
    expect(new Date(`${cols[0].day}T12:00:00Z`).getUTCDay()).toBe(5)
  })

  it('resolves exactly one weekday per encoded column, strictly increasing', () => {
    for (let i = 1; i < cols.length; i++) {
      expect(cols[i].day > cols[i - 1].day).toBe(true)
    }
    for (const c of cols) {
      const dow = new Date(`${c.day}T12:00:00Z`).getUTCDay()
      expect(dow).not.toBe(0)
      expect(dow).not.toBe(6)
    }
  })

  it('agrees with every weekday letter the sheet encodes', () => {
    const letters = ['SU', 'M', 'T', 'W', 'TH', 'F', 'SA']
    const checked = cols.filter((c) => c.sheetWeekday !== '')
    expect(checked.length).toBeGreaterThan(50)
    for (const c of checked) {
      expect(c.sheetWeekday).toBe(letters[new Date(`${c.day}T12:00:00Z`).getUTCDay()])
    }
  })

  it('spans Jan 2 – Apr 30 in exactly the number of weekdays the calendar has', () => {
    const janApr = cols.filter((c) => c.day >= FIRST_DAY && c.day <= LAST_DAY)
    expect(janApr.length).toBe(JAN_APR_COLUMN_COUNT)
    expect(janApr[janApr.length - 1].day).toBe(LAST_DAY)
  })
})

describe('ROW_MAP', () => {
  it('covers every data row exactly once', () => {
    const rows = ROW_MAP.map((m: { row: number }) => m.row)
    expect(new Set(rows).size).toBe(rows.length)
    for (let r = 5; r < GRID.length; r++) expect(rows).toContain(r)
  })

  it('never maps two rows onto the same metric+dim', () => {
    const seen = new Set<string>()
    for (const m of ROW_MAP as Array<{ skip?: string; metric?: string; dim?: string }>) {
      if (m.skip) continue
      const key = `${m.metric}/${m.dim}`
      expect(seen.has(key)).toBe(false)
      seen.add(key)
    }
  })
})

describe('parseSheet', () => {
  const { rows, warnings, dateColumns } = parseSheet(CSV)

  it('emits only Jan 2 – Apr 30 and nothing outside it', () => {
    expect(dateColumns.length).toBe(JAN_APR_COLUMN_COUNT)
    for (const r of rows) {
      expect(r.day >= FIRST_DAY).toBe(true)
      expect(r.day <= LAST_DAY).toBe(true)
    }
  })

  it('parses the fixture cleanly, with no unreadable cells', () => {
    expect(warnings).toEqual([])
  })

  it('writes the expected number of rows', () => {
    // Regression pin. If the fixture is re-exported this WILL change — rerun
    // `node scripts/generate-sheet-stats-backfill.mjs --dry-run` and update it
    // only once the per-metric breakdown has been eyeballed.
    expect(rows.length).toBe(3525)
  })

  it('never writes a blank cell as a zero', () => {
    // resigned/desirable is blank on plenty of days; the parser must skip them
    // rather than record a real 0, so its row count is below the day count.
    const desirable = rows.filter((r) => r.metric_key === 'resigned' && r.dim === 'desirable')
    expect(desirable.length).toBeLessThan(JAN_APR_COLUMN_COUNT)
    expect(desirable.every((r) => r.value > 0)).toBe(true)
  })

  // --- Sums recomputed from the raw CSV by label lookup -------------------
  it('matches the raw sheet for resigned (desirable + undesirable)', () => {
    const raw = sumRowOverJanApr(['Discipline', 'Resigned', 'Desirability', 'Desirable'])
      + sumRowOverJanApr(['Undesirable'])
    expect(parsedSum(rows, 'resigned', 'desirable') + parsedSum(rows, 'resigned', 'undesirable'))
      .toBe(raw)
  })

  it('matches the raw sheet for the resigned total', () => {
    // Sourced from the Critical Summary block — the only encoded resigned
    // TOTAL — and it must equal desirable + undesirable.
    const raw = sumRowOverJanApr(['Discipline', 'Resigned'], 107)
    expect(parsedSum(rows, 'resigned', 'total')).toBe(raw)
    expect(parsedSum(rows, 'resigned', 'total')).toBe(
      parsedSum(rows, 'resigned', 'desirable') + parsedSum(rows, 'resigned', 'undesirable'),
    )
  })

  it('matches the raw sheet for dismissed', () => {
    expect(parsedSum(rows, 'dismissed', 'total')).toBe(sumRowOverJanApr(['Dismissed']))
  })

  it('matches the raw sheet for temporary_out total', () => {
    expect(parsedSum(rows, 'temporary_out', 'total'))
      .toBe(sumRowOverJanApr(['Total Temporary Out']))
  })

  it('matches the raw sheet for hr_applied', () => {
    expect(parsedSum(rows, 'hr_applied', ''))
      .toBe(sumRowOverJanApr(['Human Resources', 'Applicants', 'Applied']))
  })

  it('matches the raw sheet for the lacking-relievers 4:1 total', () => {
    expect(parsedSum(rows, 'lacking_relievers_4_1', 'total'))
      .toBeCloseTo(sumRowOverJanApr(['Total Lacking Relievers (4:1)']), 6)
  })

  it('takes beyond-12h from the live Additional Depo Metrics block', () => {
    // The older Beyond-12h block (rows 91–93) is blank in Jan–Apr; the live
    // encoding is under Additional Depo Metrics. If the map ever pointed at the
    // dead block instead, client_request would sum to zero.
    expect(parsedSum(rows, 'beyond_12h', 'client_request'))
      .toBe(sumRowOverJanApr(['Client Request / Augmentation']))
    expect(parsedSum(rows, 'beyond_12h', 'client_request')).toBeGreaterThan(0)
    expect(parsedSum(rows, 'beyond_12h', 'hazard')).toBe(
      sumRowOverJanApr(['Additional Depo Metrics', 'Beyond 12 Hrs', 'Hazard (EL/SL/Etc)']),
    )
  })

  it('takes unmanned posts from the live block too', () => {
    expect(parsedSum(rows, 'unmanned_post', 'total_post'))
      .toBe(sumRowOverJanApr(['Unmanned Post', 'Total']))
    expect(parsedSum(rows, 'unmanned_post', 'total_post')).toBeGreaterThan(0)
  })

  it('keeps movement IN and OUT totals aligned with the sheet', () => {
    expect(parsedSum(rows, 'movement_in', 'total')).toBe(sumRowOverJanApr(['TOTAL IN']))
    expect(parsedSum(rows, 'movement_out', 'total')).toBe(sumRowOverJanApr(['TOTAL OUT']))
  })

  it('skips the dead Depo Part 4 block entirely', () => {
    expect(rows.some((r) => r.metric_key === 'guard_balance')).toBe(false)
  })
})

describe('parseLateSheet (barracks late window)', () => {
  const { rows } = parseLateSheet(CSV)
  const main = parseSheet(CSV).rows

  it('emits only barracks_occupancy, only after the Jan–Apr window', () => {
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect(r.metric_key).toBe('barracks_occupancy')
      expect(r.day > LAST_DAY).toBe(true)
    }
  })

  it('never overlaps the main window output', () => {
    expect(main.some((r) => r.metric_key === 'barracks_occupancy')).toBe(false)
  })

  it('writes the expected number of rows', () => {
    // Regression pin — same rule as the 3525 pin above: rerun the generator
    // with --dry-run and eyeball the breakdown before updating.
    expect(rows.length).toBe(40)
    expect(rows[0].day).toBe('2026-07-08')
    expect(rows[rows.length - 1].day).toBe('2026-08-13')
  })

  it('matches a label-lookup recount of the four occupant rows', () => {
    // Recomputed by label scan over the columns AFTER the Jan–Apr block —
    // a different route than ROW_MAP's row indices.
    const dateRow = GRID[3]
    const lateCols: number[] = []
    let seen = 0
    for (let c = FIRST_DATA_COL; c < dateRow.length; c++) {
      if ((dateRow[c] ?? '').trim() === '') continue
      seen++
      if (seen > JAN_APR_COLUMN_COUNT) lateCols.push(c)
    }
    const occupantRows = [
      rowIndexByLabels(['Makati Barracks \n\nDaily Occupancy \nText Report', 'Room 1, 2, 3, 4', 'Vorlish (DS)Kebrun']),
      rowIndexByLabels(['Ebrunta (NS)'], 140),
      rowIndexByLabels(['Room 1, 5, 6, 7', 'Pivelk (DS)']),
      rowIndexByLabels(['Agrel (NS)'], 140),
    ]
    let raw = 0
    for (const r of occupantRows) {
      for (const c of lateCols) {
        const v = Number((GRID[r][c] ?? '').trim())
        if (Number.isFinite(v) && (GRID[r][c] ?? '').trim() !== '') raw += v
      }
    }
    expect(rows.reduce((a, r) => a + r.value, 0)).toBe(raw)
  })

  it('every cell is a per-occupant 1', () => {
    expect(rows.every((r) => r.value === 1)).toBe(true)
  })
})

describe('layout assertions', () => {
  it('fails loudly when a row moves', () => {
    const broken = CSV.replace('Total Temporary Out', 'Temporary Out Grand Total')
    expect(() => parseSheet(broken)).toThrow(/labels moved/)
  })

  it('fails loudly when the encoding no longer starts on 2 Jan', () => {
    const grid = parseCsv(CSV)
    grid[3][5] = ''
    expect(() => resolveDateColumns(grid)).toThrow(/must start on 2026-01-02/)
  })
})
