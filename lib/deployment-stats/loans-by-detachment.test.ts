import { describe, it, expect } from 'vitest'
import {
  NOT_SPLIT_LOANS_LABEL, NO_DETACHMENT_LABEL, UNKNOWN_DETACHMENT_LABEL, buildLoansByDetachment, isLoanDetDim, loanDetId,
  loanDetachmentIds, withoutLoanDetRows,
} from './loans-by-detachment'
import { buildEraSeries, sumKpi } from './chart-data'
import { buildSummaryTable } from './summary-table'
import type { StatRow } from './types'

// Synthetic data only.
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const row = (day: string, key: string, dim: string, value: number): StatRow => ({ day, metric_key: key, dim, value, source: 'app' })
const NAMES = new Map([[A, 'Mactan Newtown'], [B, 'Hollister MOA']])

const ROWS: StatRow[] = [
  row('2026-11-02', 'loans_started', 'total', 5), row('2026-11-02', 'loans_returned', 'total', 2),
  row('2026-11-02', 'loans_started', `det:${A}`, 3), row('2026-11-02', 'loans_started', `det:${B}`, 1),
  row('2026-11-02', 'loans_started', 'det:none', 1),
  row('2026-11-02', 'loans_returned', `det:${A}`, 2),
  row('2026-11-03', 'loans_started', 'total', 1), row('2026-11-03', 'loans_started', `det:${B}`, 1),
  row('2026-11-03', 'loans_returned', 'total', 0),
]

describe('dim helpers', () => {
  it('recognises per-detachment dims and extracts only real uuids', () => {
    expect(isLoanDetDim('total')).toBe(false)
    expect(isLoanDetDim('det:none')).toBe(true)
    expect(loanDetId(`det:${A}`)).toBe(A)
    expect(loanDetId('det:none')).toBeNull()
    expect(loanDetId('det:not-a-uuid')).toBeNull()
    expect(loanDetId('total')).toBeNull()
  })

  it('withoutLoanDetRows drops only the loan det rows', () => {
    const other = row('2026-11-02', 'movement_in', 'det:x', 4)
    const out = withoutLoanDetRows([...ROWS, other])
    expect(out.some((r) => r.dim.startsWith('det:') && r.metric_key.startsWith('loans_'))).toBe(false)
    expect(out).toContain(other)
    expect(out.filter((r) => r.dim === 'total')).toHaveLength(4)
  })

  it('loanDetachmentIds lists the distinct ids inside the range', () => {
    expect(loanDetachmentIds(ROWS, '2026-11-02', '2026-11-03').sort()).toEqual([A, B])
    expect(loanDetachmentIds(ROWS, '2026-11-03', '2026-11-03')).toEqual([B])
  })
})

describe('buildLoansByDetachment', () => {
  it('sorts by started desc, labels the NULL bucket, links a real detachment, and the total equals the total rows', () => {
    const m = buildLoansByDetachment(ROWS, NAMES, '2026-11-02', '2026-11-03')!
    expect(m.total).toEqual({ started: 6, returned: 2 })
    expect(m.rows.map((r) => [r.name, r.started, r.returned])).toEqual([
      ['Mactan Newtown', 3, 2], ['Hollister MOA', 2, 0], [NO_DETACHMENT_LABEL, 1, 0],
    ])
    expect(m.rows[0].startedHref).toBe(`/dashboard/admin/deployment/guard-movement/borrowed?det=${A}&filter=all`)
    expect(m.rows[0].returnedHref).toBe(`/dashboard/admin/deployment/guard-movement/borrowed?det=${A}&filter=returned`)
    expect(m.rows[2].startedHref).toBeNull()
    // the rows add up to the headline figures
    expect(m.rows.reduce((n, r) => n + r.started, 0)).toBe(m.total.started)
    expect(m.rows.reduce((n, r) => n + r.returned, 0)).toBe(m.total.returned)
  })

  it('respects the range', () => {
    const m = buildLoansByDetachment(ROWS, NAMES, '2026-11-03', '2026-11-03')!
    expect(m.rows.map((r) => [r.name, r.started])).toEqual([['Hollister MOA', 1]])
    expect(m.total).toEqual({ started: 1, returned: 0 })
  })

  it('a loan total no detachment row accounts for shows as "Not split by detachment" so the table still adds up', () => {
    const m = buildLoansByDetachment([row('2026-11-02', 'loans_started', 'total', 4), row('2026-11-02', 'loans_started', `det:${A}`, 3)], NAMES, '2026-11-02', '2026-11-02')!
    expect(m.rows.map((r) => [r.name, r.started])).toEqual([['Mactan Newtown', 3], [NOT_SPLIT_LOANS_LABEL, 1]])
    expect(m.rows.at(-1)!.startedHref).toBeNull()
  })

  it('an id the name read could not resolve is labelled, never shown as an id', () => {
    const m = buildLoansByDetachment(ROWS, new Map(), '2026-11-02', '2026-11-02')!
    expect(m.rows[0].name).toBe(UNKNOWN_DETACHMENT_LABEL)
    expect(JSON.stringify(m.rows.map((r) => r.name))).not.toContain(A)
  })

  it('zero detachment rows are skipped; null when the range holds no loan at all', () => {
    expect(buildLoansByDetachment([row('2026-11-02', 'loans_started', `det:${A}`, 0)], NAMES, '2026-11-02', '2026-11-02')).toBeNull()
    expect(buildLoansByDetachment([], NAMES, '2026-11-02', '2026-11-02')).toBeNull()
  })

  it('ignores a malformed det dim', () => {
    const m = buildLoansByDetachment([row('2026-11-02', 'loans_started', 'total', 1), row('2026-11-02', 'loans_started', 'det:junk', 1)], NAMES, '2026-11-02', '2026-11-02')!
    expect(m.rows.map((r) => r.name)).toEqual([NOT_SPLIT_LOANS_LABEL])
  })
})

describe('readers of the loan keys select dim = total (#1906 audit)', () => {
  it('buildEraSeries (the Movements loan lines) and sumKpi over total ignore det: rows', () => {
    for (const key of ['loans_started', 'loans_returned']) {
      const opts = { from: '2026-11-02', to: '2026-11-03', granularity: 'day' as const, aggregate: 'sum' as const }
      expect(buildEraSeries(ROWS, key, 'total', opts)).toEqual(buildEraSeries(withoutLoanDetRows(ROWS), key, 'total', opts))
      expect(sumKpi(ROWS, key, 'total', '2026-11-02', '2026-11-03')).toEqual(sumKpi(withoutLoanDetRows(ROWS), key, 'total', '2026-11-02', '2026-11-03'))
    }
  })

  it('the Summary (Daily report) loans rows ignore det: rows', () => {
    const opts = { from: '2026-11-02', to: '2026-11-03', granularity: 'day' as const }
    const loansOf = (rows: StatRow[]) => buildSummaryTable(rows, { ...opts, hideEmptyRows: false }).sections.find((s) => s.id === 'loans')
    const withSplit = loansOf(ROWS)!
    expect(withSplit.rows.map((r) => r.id)).toEqual(['loans_started', 'loans_returned'])
    expect(withSplit).toEqual(loansOf(withoutLoanDetRows(ROWS)))
    expect(withSplit.rows.find((r) => r.id === 'loans_started')!.total).toBe(6)
  })
})
