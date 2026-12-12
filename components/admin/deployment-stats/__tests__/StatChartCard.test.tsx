/** @vitest-environment jsdom */
//
// StatChartCard's table view and CSV share ONE column list. A chart with import estimates /
// awaiting days / partial buckets gets the extra columns (design 2026-10-30, T5a); a chart
// without them exports exactly the columns it declared. The CSV-injection guard stays on the path.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { coverageFor } from '@/lib/deployment-stats/coverage'
import type { StackedRow } from '@/lib/deployment-stats/chart-data'
import { stackedTableColumns, stackedTableRows } from '@/lib/deployment-stats/chart-view'

const downloads: Array<{ filename: string; rows: unknown[]; columns: Array<{ label: string; field: unknown }> }> = []
vi.mock('@/lib/dashboard/csv-export', async (orig) => {
  const real = await orig<typeof import('@/lib/dashboard/csv-export')>()
  return {
    ...real,
    downloadCSV: (filename: string, rows: unknown[], columns: Array<{ label: string; field: unknown }>) => {
      downloads.push({ filename, rows, columns })
    },
  }
})
vi.mock('html-to-image', () => ({ toPng: vi.fn() }))

import { toPng } from 'html-to-image'
import { toCsvString } from '@/lib/dashboard/csv-export'
import { StatChartCard } from '../StatChartCard'

const DIMS = [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }]
const COLUMNS = stackedTableColumns(DIMS)

function card(rows: Array<Record<string, string | number | null>>, extra: Partial<Parameters<typeof StatChartCard>[0]> = {}) {
  return render(
    <StatChartCard
      title="Test chart"
      metricKeys={[]}
      filename="test-chart"
      tableRows={rows}
      tableColumns={COLUMNS}
      isEmpty={false}
      {...extra}
    >
      <div>the chart</div>
    </StatChartCard>,
  )
}

const headers = () => screen.getAllByRole('columnheader').map((h) => h.textContent)
const csvOf = () => {
  const d = downloads[downloads.length - 1]
  return toCsvString(d.rows as never[], d.columns as never[])
}

beforeEach(() => { downloads.length = 0 })

describe('StatChartCard columns', () => {
  it('an exact chart shows and exports exactly the declared columns', () => {
    card([{ day: '2026-10-26', a: 1, b: 2 }])
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(headers()).toEqual(['Day', 'Alpha', 'Beta'])
    fireEvent.click(screen.getByLabelText('Export CSV'))
    expect(csvOf()).toBe('Day,Alpha,Beta\n2026-10-26,1,2')
  })

  it('adds an estimated column beside each dim that carries one, in the table AND the CSV', () => {
    card([
      { day: '2026-10-26', a: 1, b: 2 },
      { day: '2026-10-27', a: 3.5, a__est: 1.5, b: 2 },
    ])
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(headers()).toEqual(['Day', 'Alpha', 'Alpha (of which estimated)', 'Beta'])
    expect(screen.getAllByRole('row')[2].textContent).toBe('2026-10-273.51.52')
    fireEvent.click(screen.getByLabelText('Export CSV'))
    expect(csvOf()).toBe(
      'Day,Alpha,Alpha (of which estimated),Beta\n2026-10-26,1,,2\n2026-10-27,3.5,1.5,2',
    )
  })

  it('adds awaiting and days-with-data columns from the bucket info, only when a bucket needs them', () => {
    const rows = [
      { day: '2026-10-19', a: 4, b: 1 },
      { day: '2026-10-26', a: 2, b: 1 },
    ] as unknown as StackedRow[]
    const withInfo = stackedTableRows(rows, [
      { observedDays: 7, totalDays: 7, awaitingDays: 0 },
      { observedDays: 3, totalDays: 7, awaitingDays: 3 },
    ])
    card(withInfo)
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(headers()).toEqual(['Day', 'Alpha', 'Beta', 'Awaiting import (days)', 'Days with data'])
    fireEvent.click(screen.getByLabelText('Export CSV'))
    expect(csvOf()).toBe(
      'Day,Alpha,Beta,Awaiting import (days),Days with data\n2026-10-19,4,1,,\n2026-10-26,2,1,3,3 of 7',
    )
  })

  it('a full, exact bucket list with info attached still exports the declared columns only', () => {
    const rows = [{ day: '2026-10-19', a: 4, b: 1 }] as unknown as StackedRow[]
    card(stackedTableRows(rows, [{ observedDays: 7, totalDays: 7, awaitingDays: 0 }]))
    fireEvent.click(screen.getByLabelText('Export CSV'))
    expect(csvOf()).toBe('Day,Alpha,Beta\n2026-10-19,4,1')
  })

  it('honours caller-chosen row keys', () => {
    card([{ day: 'd', a: 1, b: 2, waiting: 2, cov: '1 of 7' }], { awaitingKey: 'waiting', coverageKey: 'cov' })
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(headers()).toEqual(['Day', 'Alpha', 'Beta', 'Awaiting import (days)', 'Days with data'])
  })

  it('keeps the CSV-injection guard on the exported cells', () => {
    card([{ day: '=HYPERLINK("x")', a: 1, b: 2 }])
    fireEvent.click(screen.getByLabelText('Export CSV'))
    const cell = csvOf().split('\n')[1].split(',')[0]
    expect(cell.startsWith('=')).toBe(false) // neutralised by lib/csv escapeCsvCell
  })
})

describe('StatChartCard coverage chip (U2)', () => {
  it('shows ONE chip for several metrics, not one badge each', () => {
    card([{ day: '2026-10-26', a: 1, b: 2 }], { metricKeys: ['resigned', 'awol_notice', 'hr_applied', 'hr_passed'] })
    const chips = screen.getAllByRole('button', { name: /data caveat/ })
    expect(chips).toHaveLength(1)
    expect(chips[0].textContent).toBe('Sheet era only ·3')
    fireEvent.click(chips[0])
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getAllByRole('listitem')[0].textContent).toContain(coverageFor('hr_passed')!.label)
  })

  it('shows no chip when no metric has a caveat', () => {
    card([{ day: '2026-10-26', a: 1, b: 2 }], { metricKeys: ['lacking_relievers_4_1'] })
    expect(screen.queryByRole('button', { name: /data caveat/ })).toBeNull()
  })
})

describe('StatChartCard empty states (U5)', () => {
  it('without emptyState the tall "No data" block is unchanged', () => {
    card([], { isEmpty: true, emptyHint: 'Try a wider range.' })
    expect(screen.getByText('No data in the selected range.')).toBeTruthy()
    expect(screen.getByText('Try a wider range.')).toBeTruthy()
    expect(document.querySelector('[data-compact-empty]')).toBeNull()
  })

  it('with emptyState: title, chip and ONE compact line with its action, and no chart', () => {
    card([], {
      isEmpty: true,
      metricKeys: ['warning'],
      emptyState: { text: 'No warning totals recorded for this range.', action: { href: '/dashboard/admin/deployment/statistics/manual', label: 'Manual Entry →' } },
    })
    expect(screen.getByRole('heading', { name: 'Test chart' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /data caveat/ })).toBeTruthy() // the chip stays
    const compact = document.querySelector('[data-compact-empty]') as HTMLElement
    expect(compact.textContent).toContain('No warning totals recorded for this range.')
    expect(screen.getByRole('link', { name: 'Manual Entry →' }).getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/manual')
    expect(screen.queryByText('No data in the selected range.')).toBeNull()
    expect(screen.queryByText('the chart')).toBeNull()
    // reserves no chart height: the body block has no fixed or minimum height class
    expect(compact.parentElement!.className).not.toMatch(/(^|\s)(h-|min-h-|py-10)/)
  })

  it('an empty chart with a compact state still lets "Show table" offer the rows the chart cannot plot', () => {
    card([{ day: '2026-10-26', a: null, b: 4 }], { isEmpty: true, emptyState: { text: 'Nothing plotted.' } })
    expect(document.querySelector('[data-compact-empty]')).not.toBeNull()
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(document.querySelector('[data-compact-empty]')).toBeNull()
    expect(headers()).toEqual(['Day', 'Alpha', 'Beta'])
    fireEvent.click(screen.getByLabelText('Show chart'))
    expect(document.querySelector('[data-compact-empty]')).not.toBeNull()
  })

  it('an empty chart with a compact state and NO rows keeps the compact state when the table is toggled', () => {
    card([], { isEmpty: true, emptyState: { text: 'Nothing plotted.' } })
    fireEvent.click(screen.getByLabelText('Show table'))
    expect(document.querySelector('[data-compact-empty]')).not.toBeNull()
  })
})

describe('StatChartCard touch targets and text size (U12, U11)', () => {
  it('the CSV, PNG and table-view buttons are 44px on a phone (TAP_ICON_MD) and keep their small icons', () => {
    card([{ day: '2026-10-26', a: 1, b: 2 }])
    for (const name of ['Export CSV', 'Export PNG', 'Show table']) {
      const button = screen.getByRole('button', { name })
      for (const cls of TAP_ICON_MD.split(' ')) expect(button.className, name).toContain(cls)
      expect(button.className).toContain('min-h-[44px]')
      expect(button.className).toContain('min-w-[44px]')
      expect(button.querySelector('svg')!.getAttribute('class')).toContain('h-3.5')
    }
  })

  it('the PNG error line is 12px (text-xs), not 10px', async () => {
    vi.mocked(toPng).mockRejectedValueOnce(new Error('nope'))
    card([{ day: '2026-10-26', a: 1, b: 2 }])
    fireEvent.click(screen.getByLabelText('Export PNG'))
    const status = await waitFor(() => screen.getByRole('status'))
    expect(status.className).toContain('text-xs')
    expect(status.className).not.toContain('text-[10px]')
  })
})
