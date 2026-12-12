import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({ csv: null as null | { rows: Record<string, unknown>[] } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: { csv: { rows: Record<string, unknown>[] } }) => {
    h.csv = p.csv
    return null
  },
}))

import ExpiredHistoryTable from './ExpiredHistoryTable'
import { shapeExpiredHistory } from '@/lib/doc201/expired-history'

// Two years on the axis; companyTotals spans the FULL series (one entry per month).
const twoYears = shapeExpiredHistory(
  [
    { month: '2026-11', doc_key: 'nbi_clearance', expired_count: 10 },
    { month: '2026-12', doc_key: 'nbi_clearance', expired_count: 12 },
    { month: '2027-01', doc_key: 'nbi_clearance', expired_count: 15 },
    { month: '2027-02', doc_key: 'nbi_clearance', expired_count: 14 },
  ],
  '2026-11-01',
  '2027-02-10',
)
const companyTotals = [100, 200, 300, 400]

function renderScoped() {
  window.history.replaceState(null, '', '/overview')
  return render(
    <ExpiredHistoryTable
      label="Expired documents — monthly history"
      data={twoYears}
      today="2027-02-10"
      typeIdByKey={{}}
      initialView="all"
      isScoped
      companyTotals={companyTotals}
      filename="expired-monthly-history"
    />,
  )
}

const companyRowCells = () =>
  within(screen.getByText('Company-wide').closest('tr') as HTMLElement)
    .getAllByRole('cell').slice(1).map((c) => c.firstChild?.textContent)

beforeEach(() => { h.csv = null })

describe('ExpiredHistoryTable Company-wide row across years', () => {
  it('keeps the scoped Company-wide row for the default year, with that year\'s values (screen + CSV)', () => {
    renderScoped()
    expect(companyRowCells()).toEqual(['300', '400'])
    const row = h.csv!.rows.find((r) => r.document === 'Company-wide total')
    expect(row).toMatchObject({ '2027-01': 300, '2027-02': 400 })
    expect(row).not.toHaveProperty('2026-11')
  })

  it('keeps it for the earlier year too, with that year\'s values (screen + CSV)', async () => {
    renderScoped()
    await userEvent.setup().click(screen.getByRole('button', { name: '2026' }))
    expect(companyRowCells()).toEqual(['100', '200'])
    const row = h.csv!.rows.find((r) => r.document === 'Company-wide total')
    expect(row).toMatchObject({ '2026-11': 100, '2026-12': 200 })
  })
})
