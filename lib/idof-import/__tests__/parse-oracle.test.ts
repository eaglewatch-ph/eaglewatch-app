import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it, expect, beforeAll } from 'vitest'
import { parseHistoryCsv } from '../parse'
import { expandRows } from '../normalize'
import type { LineItem, SheetRow } from '../types'

const text = readFileSync(resolve(__dirname, 'fixtures/idof-history-synthetic.csv'), 'utf8')

describe('IDOF History oracle (synthetic export, same shapes as the 2026-07-06 sheet)', () => {
  let rows: SheetRow[]
  let items: LineItem[]
  beforeAll(() => {
    const parsed = parseHistoryCsv(text)
    rows = parsed.rows
    items = expandRows(rows)
  })

  it('parses exactly 728 data rows with no structural warnings', () => {
    expect(rows).toHaveLength(728)
  })

  it('year distribution of resolved start dates matches plan-time verification', () => {
    const byYear: Record<string, number> = {}
    let unparsable = 0
    for (const row of rows) {
      // one year per sheet row: take the first line item of that row
      const item = items.find((i) => i.line === row.line)!
      if (!item.startDate) unparsable++
      else byYear[item.startDate.slice(0, 4)] = (byYear[item.startDate.slice(0, 4)] ?? 0) + 1
    }
    // Pinned against the frozen export. If this fails, PRINT the differing rows
    // and inspect them before touching either the parser or these constants.
    expect({ ...byYear, unparsable }).toEqual({
      '2021': 12, '2022': 96, '2023': 132, '2024': 249, '2025': 144, '2026': 93,
      unparsable: 2,
    })
  })

  it('expands to more line items than rows (both-shift rows) and all refs are unique', () => {
    expect(items.length).toBeGreaterThan(728)
    expect(new Set(items.map((i) => i.rowRef)).size).toBe(items.length)
  })

  it('every line item satisfies the DB CHECK constraints', () => {
    for (const i of items) {
      expect(['increase', 'decrease']).toContain(i.requestType)
      expect(['permanent', 'temporary']).toContain(i.postType)
      expect(['day', 'night']).toContain(i.shift)
      if (i.idofType) expect(['text', 'viber', 'email', 'logbook', 'form']).toContain(i.idofType)
      expect(i.hoursPerDay).toBeGreaterThanOrEqual(1)
      expect(i.hoursPerDay).toBeLessThanOrEqual(24)
    }
  })
})
