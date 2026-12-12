// app/dashboard/admin/human-resources/experience/export-columns.test.ts
// The monthly-stock CSV has to RECONCILE, not merely render: its movement
// columns claim to explain the gap between two of its own Total cells, and a
// reader in Sheets will check that with a formula. These tests pin the claim
// on the rendered text — headers, blanks, sign handling and all — rather than
// on the row objects behind it, because every failure mode this guards against
// (a `-`-leading cell neutralized into TEXT, a blank printed as 0, a column
// appended in the wrong place) only exists once the row has become a string.
import { describe, expect, it } from 'vitest'
import { toCsv } from '@/lib/csv'
import { DAYS_PER_YEAR } from '@/lib/experience/constants'
import { decomposeStockDelta, type StockDelta, type StockMember } from '@/lib/experience/stock-decomposition'
import { stockMonthlyRows, type StockSeriesRow } from '@/lib/experience/stock-series'
import { STOCK_SERIES_CSV_COLUMNS } from './export-columns'

const TODAY = '2026-08-24'
const MONTHS = ['2026-06', '2026-07', '2026-08']

/** Parse back what a spreadsheet would read. Every cell these columns emit is
 *  a plain number or a single word, so no quoting can occur. */
function parse(csv: string): { header: string[]; rows: Record<string, string>[] } {
  const [head, ...lines] = csv.split('\r\n')
  const header = head.split(',')
  return {
    header,
    rows: lines.map(l => Object.fromEntries(l.split(',').map((v, i) => [header[i], v]))),
  }
}

const num = (s: string) => Number(s)

/** A roster as of one month-end, given each member's tenure in whole years. */
const roster = (members: Record<string, number>): StockMember[] =>
  Object.entries(members).map(([id, years]) => ({ id, days: years * DAYS_PER_YEAR }))

const seriesRow = (as_of: string, members: StockMember[]): StockSeriesRow => ({
  as_of,
  counted: members.length,
  unknown: 0,
  total_days: members.reduce((s, m) => s + m.days, 0),
  avg_days: members.length ? members.reduce((s, m) => s + m.days, 0) / members.length : null,
  median_days: null,
  hires: 0,
  hires_known: members.length,
  at_risk_days: null,
})

describe('STOCK_SERIES_CSV_COLUMNS — movement split', () => {
  // One story told twice: the levels come from the aggregate RPC's totals, the
  // split from decomposing the per-member rosters those totals summarize. The
  // route builds both from the same month-ends, so the identity below is the
  // real production path, not an arrangement of hand-picked numbers.
  const predecessor = roster({ a: 5, b: 3, c: 1 })            // 2026-05-31
  const jun = roster({ a: 5.1, b: 3.1, d: 0.5 })              // c left, d joined
  const jul = roster({ a: 5.2, b: 3.2, d: 0.6, e: 8 })        // e joined (a veteran)
  const aug = roster({ a: 5.3, d: 0.7, e: 8.1 })              // b left
  const rosters = [predecessor, jun, jul, aug]

  const deltas = new Map<string, StockDelta | null>(
    MONTHS.map((month, i) => [month, decomposeStockDelta(rosters[i], rosters[i + 1])]),
  )
  const rows = stockMonthlyRows(
    [seriesRow('2026-06-30', jun), seriesRow('2026-07-31', jul), seriesRow(TODAY, aug)],
    MONTHS, TODAY, deltas,
  )
  const csv = parse(toCsv(STOCK_SERIES_CSV_COLUMNS, rows))

  it('keeps the split columns at the END, after the levels', () => {
    // The table is shared by all six stock tiles' downloads — a tile's own
    // metric must never be pushed out of the column a reader expects it in.
    expect(csv.header.slice(0, 9)).toEqual([
      'Month', 'As of', 'Total experience (yrs)', 'Average per guard (yrs)', 'Median per guard (yrs)',
      'New hires % (year to date)', 'Guards counted', 'Unknown tenure', 'Experience at risk (yrs)',
    ])
    expect(csv.header.slice(9)).toEqual([
      'Accrued (yrs)', 'Accrual direction', 'Joined (yrs)', 'Guards joined',
      'Left (yrs)', 'Guards left', 'Guards stayed',
    ])
  })

  it('reconciles: each month’s Total moves by exactly ±Accrued + Joined − Left', () => {
    for (let i = 1; i < csv.rows.length; i++) {
      const r = csv.rows[i]
      const moved = num(r['Total experience (yrs)']) - num(csv.rows[i - 1]['Total experience (yrs)'])
      const accrued = num(r['Accrued (yrs)']) * (r['Accrual direction'] === 'loss' ? -1 : 1)
      const explained = accrued + num(r['Joined (yrs)']) - num(r['Left (yrs)'])
      // EXACTLY, not "to one decimal". Rounding each part independently used
      // to leave the printed cells 0.1 apart from the printed movement (the
      // live McDonalds case in displayStockDelta's header), which a SUM in a
      // spreadsheet surfaces immediately — the whole reason someone downloads
      // this table. `deltaDisplay` rounds the parts against this same Total
      // column, so a reader adding up the cells lands on the cell above.
      expect(Math.round(explained * 10)).toBe(Math.round(moved * 10))
    }
  })

  it('carries the head-counts that make the years readable', () => {
    // −8 yrs is a different month if it is one veteran rather than ten
    // first-weekers, and the years columns alone cannot say which.
    expect(csv.rows[0]['Guards joined']).toBe('1')  // d
    expect(csv.rows[0]['Guards left']).toBe('1')    // c
    expect(csv.rows[0]['Guards stayed']).toBe('2')  // a, b
    expect(csv.rows[2]['Guards left']).toBe('1')    // b
    expect(csv.rows[2]['Left (yrs)']).toBe('3.2')   // b's full tenure walks out
  })

  it('writes a shrinking accrual as an unsigned magnitude plus a direction', () => {
    // The trap this exists for: lib/csv.ts neutralizes any `-`-leading cell
    // into TEXT ('-1.5), which silently breaks every SUM written over the
    // column. accrualYears is signed on purpose — a corrected start date can
    // shrink a staying guard's reconstructed tenure — so the sign travels in
    // words instead.
    const shrunk = new Map<string, StockDelta | null>([
      ['2026-06', decomposeStockDelta(roster({ a: 5, b: 3 }), roster({ a: 3.5, b: 3 }))],
    ])
    const out = parse(toCsv(STOCK_SERIES_CSV_COLUMNS, stockMonthlyRows(
      [seriesRow('2026-06-30', roster({ a: 3.5, b: 3 }))], ['2026-06'], TODAY, shrunk,
    )))
    expect(out.rows[0]['Accrued (yrs)']).toBe('1.5')
    expect(out.rows[0]['Accrual direction']).toBe('loss')
    expect(out.rows[0]['Accrued (yrs)'].startsWith('-')).toBe(false)
  })

  it('calls a movement below the tiles’ own display threshold flat', () => {
    const tiny = new Map<string, StockDelta | null>([
      ['2026-06', decomposeStockDelta(roster({ a: 5 }), roster({ a: 5.01 }))],
    ])
    const out = parse(toCsv(STOCK_SERIES_CSV_COLUMNS, stockMonthlyRows(
      [seriesRow('2026-06-30', roster({ a: 5.01 }))], ['2026-06'], TODAY, tiny,
    )))
    expect(out.rows[0]['Accrual direction']).toBe('flat')
  })

  it('leaves every split cell EMPTY when the movement is unknown', () => {
    // A failed predecessor reading, or a caller that asked only for levels.
    // Blank, never 0 — a printed zero asserts that nothing moved, which is a
    // claim the data never made.
    const out = parse(toCsv(STOCK_SERIES_CSV_COLUMNS, stockMonthlyRows(
      [seriesRow('2026-06-30', jun)], ['2026-06'], TODAY,
    )))
    for (const h of csv.header.slice(9)) expect(out.rows[0][h]).toBe('')
    // …while the levels beside them still print.
    expect(out.rows[0]['Guards counted']).toBe('3')
  })

  it('prints a genuine zero as 0.0, not as a blank', () => {
    // Nobody joined is a fact. It must not read the same as "we don't know".
    const noJoiners = new Map<string, StockDelta | null>([
      ['2026-06', decomposeStockDelta(roster({ a: 5, b: 3 }), roster({ a: 5.1 }))],
    ])
    const out = parse(toCsv(STOCK_SERIES_CSV_COLUMNS, stockMonthlyRows(
      [seriesRow('2026-06-30', roster({ a: 5.1 }))], ['2026-06'], TODAY, noJoiners,
    )))
    expect(out.rows[0]['Joined (yrs)']).toBe('0.0')
    expect(out.rows[0]['Guards joined']).toBe('0')
    expect(out.rows[0]['Left (yrs)']).toBe('3.0')
  })
})
