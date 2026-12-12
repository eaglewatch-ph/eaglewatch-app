import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

import ExpiredHistoryTable from './ExpiredHistoryTable'
import { shapeExpiredHistory } from '@/lib/doc201/expired-history'
import { buildKpiSheetClipboardText } from '@/lib/doc201/kpi-sheet-clipboard'

const COPY_FAILED = 'Copy failed — your browser may not allow clipboard access'

const data = shapeExpiredHistory(
  [
    { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 4 },
    { month: '2026-01', doc_key: 'lesc', expired_count: 900 },
    { month: '2026-02', doc_key: 'nbi_clearance', expired_count: 5 },
    { month: '2026-02', doc_key: 'drug_test', expired_count: 2 },
  ],
  '2026-01-01',
  '2026-02-20',
)

function renderTable(props: { isScoped?: boolean; scopeName?: string | null; initialView?: 'all' | 'clinic' } = {}) {
  return render(
    <ExpiredHistoryTable
      label="Expired documents — monthly history"
      data={data}
      today="2026-02-20"
      typeIdByKey={{}}
      initialView={props.initialView ?? 'all'}
      isScoped={props.isScoped ?? false}
      scopeName={props.scopeName ?? null}
      filename="expired-monthly-history"
    />,
  )
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.clearAllMocks() })

describe('ExpiredHistoryTable — Copy for KPI sheet', () => {
  it('click writes the helper output and flips to Copied!', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined) // after setup(): it installs its own stub
    renderTable()
    await user.click(screen.getByRole('button', { name: 'Copy for KPI sheet' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied!' })).toBeInTheDocument())
    expect(write).toHaveBeenCalledTimes(1)
    expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(data, '2026'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('copies the full series even while the Clinic docs view is on', async () => {
    const user = userEvent.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    renderTable({ initialView: 'clinic' })
    await user.click(screen.getByRole('button', { name: 'Copy for KPI sheet' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(data, '2026')))
  })

  it('a rejected clipboard write toasts the failure and does not flash Copied!', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    renderTable()
    await user.click(screen.getByRole('button', { name: 'Copy for KPI sheet' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(COPY_FAILED))
    expect(screen.queryByRole('button', { name: 'Copied!' })).toBeNull()
  })

  it('says the copy is scoped to the detachment, in the label and the tooltip', () => {
    renderTable({ isScoped: true, scopeName: 'Alpha Mall' })
    const btn = screen.getByRole('button', { name: 'Copy for KPI sheet (this detachment)' })
    expect(btn).toHaveAttribute('title', expect.stringContaining("Alpha Mall's figures (not the company-wide ones)"))
  })

  it('unscoped tooltip says company-wide', () => {
    renderTable()
    expect(screen.getByRole('button', { name: 'Copy for KPI sheet' }))
      .toHaveAttribute('title', expect.stringContaining('company-wide'))
  })

  describe('which year it copies', () => {
    // Two years on the axis; `today` decides whether the default chip and kpiSheetYear agree.
    const twoYears = shapeExpiredHistory(
      [
        { month: '2025-12', doc_key: 'nbi_clearance', expired_count: 7 },
        { month: '2026-01', doc_key: 'nbi_clearance', expired_count: 4 },
      ],
      '2025-12-01',
      '2026-01-15',
    )
    function renderYears(today: string, initialYear?: string, initialYearExplicit?: boolean) {
      return render(
        <ExpiredHistoryTable
          label="Expired documents — monthly history"
          data={twoYears}
          today={today}
          typeIdByKey={{}}
          initialView="all"
          initialYear={initialYear}
          initialYearExplicit={initialYearExplicit}
          isScoped={false}
          filename="expired-monthly-history"
        />,
      )
    }
    const copyBtn = () => screen.getByRole('button', { name: 'Copy for KPI sheet' })

    it('in January the default chip (new year) still copies the previous year, and the tooltip says so', async () => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      renderYears('2026-01-15')
      expect(copyBtn()).toHaveAttribute('title', expect.stringContaining('Copies 2025 company-wide'))
      await user.click(copyBtn())
      await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(twoYears, '2025')))
    })

    it('clicking the current-year chip in January copies the current year', async () => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      renderYears('2026-01-15')
      await user.click(screen.getByRole('button', { name: '2026' }))
      expect(copyBtn()).toHaveAttribute('title', expect.stringContaining('Copies 2026 company-wide'))
      await user.click(copyBtn())
      await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(twoYears, '2026')))
    })

    it('a year given in the URL (?hy=) is copied as chosen', async () => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      renderYears('2026-01-15', '2026', true)
      await user.click(copyBtn())
      await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(twoYears, '2026')))
    })

    it('outside January the default chip copies the current year', async () => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
      renderYears('2026-02-15')
      expect(copyBtn()).toHaveAttribute('title', expect.stringContaining('Copies 2026 company-wide'))
      await user.click(copyBtn())
      await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(twoYears, '2026')))
    })
  })
})
