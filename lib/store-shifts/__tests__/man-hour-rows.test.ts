import { describe, it, expect } from 'vitest'
import { mergeManHourRows } from '../man-hour-rows'

const cell = (total: number) => ({ day: total, night: 0, total })
const zero = { day: 0, night: 0, total: 0 }

describe('mergeManHourRows', () => {
  it('a cohort-only region (closed-since store, no current store there) appears with scheduled 0', () => {
    const rows = mergeManHourRows(
      ['NCR', 'Luzon'],
      [{ region: 'NCR', cell: cell(12) }, { region: 'Luzon', cell: cell(0) }, { region: 'Combined', cell: cell(12) }],
      [{ region: 'NCR', cell: cell(12) }, { region: 'Luzon', cell: cell(0) }, { region: 'Other', cell: cell(12) }, { region: 'Combined', cell: cell(24) }],
    )
    const other = rows.find((r) => r.region === 'Other')
    expect(other).toEqual({ region: 'Other', scheduled: zero, authorized: cell(12) })
    // the rows add up to Combined on the authorized side — nothing hidden
    const authSum = rows.filter((r) => r.region !== 'Combined').reduce((n, r) => n + r.authorized.total, 0)
    expect(authSum).toBe(rows.find((r) => r.region === 'Combined')!.authorized.total)
  })

  it('a today-only region (store opened since the as-of date) appears with authorized 0', () => {
    const rows = mergeManHourRows(
      ['NCR'],
      [{ region: 'NCR', cell: cell(12) }, { region: 'Other', cell: cell(8) }, { region: 'Combined', cell: cell(20) }],
      [{ region: 'NCR', cell: cell(12) }, { region: 'Combined', cell: cell(12) }],
    )
    expect(rows.find((r) => r.region === 'Other')).toEqual({ region: 'Other', scheduled: cell(8), authorized: zero })
  })

  it('orders config regions first (config order, only those present), then extras in first-seen order (scheduled before authorized), Combined last', () => {
    const rows = mergeManHourRows(
      ['Luzon', 'NCR'],
      [{ region: 'Zed', cell: cell(1) }, { region: 'NCR', cell: cell(2) }, { region: 'Combined', cell: cell(3) }],
      [{ region: 'Combined', cell: cell(9) }, { region: 'Alpha', cell: cell(4) }, { region: 'Zed', cell: cell(5) }, { region: 'Luzon', cell: cell(6) }],
    )
    expect(rows.map((r) => r.region)).toEqual(['Luzon', 'NCR', 'Zed', 'Alpha', 'Combined'])
  })

  it('always ends with exactly one Combined row, even when neither side carries one', () => {
    const rows = mergeManHourRows(['NCR'], [], [])
    expect(rows.map((r) => r.region)).toEqual(['Combined'])
    expect(rows[0]).toEqual({ region: 'Combined', scheduled: zero, authorized: zero })
  })

  it('same region lists on both sides pair up cell for cell', () => {
    const rows = mergeManHourRows(
      ['NCR'],
      [{ region: 'NCR', cell: cell(12) }, { region: 'Combined', cell: cell(12) }],
      [{ region: 'NCR', cell: cell(24) }, { region: 'Combined', cell: cell(24) }],
    )
    expect(rows).toEqual([
      { region: 'NCR', scheduled: cell(12), authorized: cell(24) },
      { region: 'Combined', scheduled: cell(12), authorized: cell(24) },
    ])
  })
})
