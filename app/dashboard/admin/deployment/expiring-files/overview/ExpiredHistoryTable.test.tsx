import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import ExpiredHistoryTable from './ExpiredHistoryTable'
import {
  isExplicitExpiredHistoryYear, parseExpiredHistoryYear, shapeExpiredHistory,
} from '@/lib/doc201/expired-history'
import { buildKpiSheetClipboardText } from '@/lib/doc201/kpi-sheet-clipboard'

afterEach(() => { vi.restoreAllMocks() })

function renderTable(frozen: Record<string, string>) {
  const data = shapeExpiredHistory(
    [
      { month: '2026-06', doc_key: 'nbi_clearance', expired_count: 4 },
      { month: '2026-07', doc_key: 'nbi_clearance', expired_count: 5 },
      { month: '2026-08', doc_key: 'nbi_clearance', expired_count: 6 },
    ],
    '2026-06-01',
    '2026-08-20',
    frozen,
  )
  return render(
    <ExpiredHistoryTable
      label="Expired documents — monthly history"
      data={data}
      today="2026-08-20"
      typeIdByKey={{}}
      initialView="all"
      isScoped={false}
      filename="expired-monthly-history"
    />,
  )
}

describe('ExpiredHistoryTable frozen months', () => {
  it('shows a lock only on frozen month headers, with the freeze date', () => {
    renderTable({ '2026-06': '2026-07-01T00:10:00Z', '2026-07': '2026-08-01T00:10:00Z' })
    const locks = screen.getAllByTestId('frozen-month-lock')
    expect(locks).toHaveLength(2)
    expect(locks[0]).toHaveAttribute('aria-label', 'Frozen 1 Jul 2026 — this month no longer changes')
    expect(locks[0]).toHaveAttribute('title', 'Frozen 1 Jul 2026 — this month no longer changes')
    expect(locks[1]).toHaveAttribute('aria-label', 'Frozen 1 Aug 2026 — this month no longer changes')

    const headers = screen.getAllByRole('columnheader')
    // Document, Jun, Jul, Aug — the current month (Aug) is not frozen.
    expect(within(headers[1]).getByTestId('frozen-month-lock')).toBeInTheDocument()
    expect(within(headers[2]).getByTestId('frozen-month-lock')).toBeInTheDocument()
    expect(within(headers[3]).queryByTestId('frozen-month-lock')).not.toBeInTheDocument()
  })

  it('keeps the * minimum marker on pre-Jul months, frozen or not', () => {
    renderTable({ '2026-06': '2026-07-01T00:10:00Z' })
    const headers = screen.getAllByRole('columnheader')
    expect(headers[1]).toHaveTextContent('Jun 2026 *')
    expect(headers[2]).not.toHaveTextContent('*')
  })

  it('renders no locks when nothing is frozen', () => {
    renderTable({})
    expect(screen.queryByTestId('frozen-month-lock')).not.toBeInTheDocument()
  })
})

describe('ExpiredHistoryTable document chips', () => {
  const multi = shapeExpiredHistory(
    [
      { month: '2026-07', doc_key: 'nbi_clearance', expired_count: 4 },
      { month: '2026-07', doc_key: 'police_clearance', expired_count: 3 },
      { month: '2026-07', doc_key: 'barangay_clearance', expired_count: 2 },
      { month: '2026-07', doc_key: 'lesc', expired_count: 100 },
      { month: '2026-07', doc_key: 'drug_test', expired_count: 7 },
      { month: '2026-08', doc_key: 'nbi_clearance', expired_count: 5 },
      { month: '2026-08', doc_key: 'police_clearance', expired_count: 4 },
      { month: '2026-08', doc_key: 'barangay_clearance', expired_count: 3 },
      { month: '2026-08', doc_key: 'lesc', expired_count: 110 },
    ],
    '2026-07-01',
    '2026-08-20',
  )

  function renderMulti(withTargets = false) {
    window.history.replaceState(null, '', '/overview')
    return render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={multi}
        today="2026-08-20"
        typeIdByKey={{}}
        initialView="all"
        isScoped={false}
        filename="expired-monthly-history"
        target={withTargets ? { kind: 'backlog', value: 50, month: '2026-12' } : null}
      />,
    )
  }

  it('renders the seven chips in order inside a labelled group, All docs pressed', () => {
    renderMulti()
    const group = screen.getByRole('group', { name: 'Filter monthly history by document' })
    const chips = within(group).getAllByRole('button')
    expect(chips.map((c) => c.textContent)).toEqual([
      'All docs', 'License (LESC)', 'Training cert', 'NBI, Police, Barangay', 'Clinic docs', 'Neuro', 'Drug test',
    ])
    expect(chips[0]).toHaveAttribute('aria-pressed', 'true')
    expect(chips[1]).toHaveAttribute('aria-pressed', 'false')
  })

  it('NBI, Police, Barangay shows only those three rows and their summed Total', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderMulti()
    await user.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    const body = screen.getAllByRole('row').slice(1)
    const labels = body.map((r) => within(r).getAllByRole('cell')[0].textContent)
    expect(labels).toEqual(['NBI', 'Police', 'Barangay', 'Total', 'Change']) // owner display order
    const total = body[3]
    expect(within(total).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Total', '9', '12'])
    expect(screen.getByRole('button', { name: 'NBI, Police, Barangay' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('Clinic docs counts only APE and Chest PA (Neuro and Drug test keep their own chips)', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    const data = shapeExpiredHistory(
      [
        { month: '2026-07', doc_key: 'medical_cert', expired_count: 10 },
        { month: '2026-07', doc_key: 'chest_xray', expired_count: 4 },
        { month: '2026-07', doc_key: 'neuro_psych', expired_count: 6 },
        { month: '2026-07', doc_key: 'drug_test', expired_count: 7 },
        { month: '2026-08', doc_key: 'medical_cert', expired_count: 11 },
        { month: '2026-08', doc_key: 'chest_xray', expired_count: 5 },
        { month: '2026-08', doc_key: 'neuro_psych', expired_count: 9 },
      ],
      '2026-07-01',
      '2026-08-20',
    )
    window.history.replaceState(null, '', '/overview')
    render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={data}
        today="2026-08-20"
        typeIdByKey={{}}
        initialView="all"
        isScoped={false}
        filename="expired-monthly-history"
        target={null}
      />,
    )
    const clinic = screen.getByRole('button', { name: 'Clinic docs' })
    expect(clinic).toHaveAttribute('title', 'Count only the clinic medical documents: APE, Chest PA')
    await user.click(clinic)
    const body = screen.getAllByRole('row').slice(1)
    expect(body.map((r) => within(r).getAllByRole('cell')[0].textContent)).toEqual(['APE', 'Chest PA', 'Total', 'Change'])
    expect(within(body[2]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Total', '14', '16'])
  })

  it('License (LESC) writes ?hist=lesc and All docs clears it', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderMulti()
    await user.click(screen.getByRole('button', { name: 'License (LESC)' }))
    expect(window.location.search).toBe('?hist=lesc')
    await user.click(screen.getByRole('button', { name: 'All docs' }))
    expect(window.location.search).toBe('')
  })

  it('hides the target rows and explains why under a single-doc view', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderMulti(true)
    expect(screen.getByText(/Backlog/i, { selector: 'td' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Drug test' }))
    expect(screen.queryByText(/Backlog/i, { selector: 'td' })).not.toBeInTheDocument()
    expect(screen.getByText(/Targets are hidden in this view/)).toBeInTheDocument()
    expect(screen.getByText(/Total for just Drug test/)).toBeInTheDocument()
  })
})

describe('ExpiredHistoryTable owner row order', () => {
  it('lists the doc rows LESC, Training, NBI, Police, Barangay, then clinic docs, Neuro, Drug test', () => {
    const data = shapeExpiredHistory([], '2026-07-01', '2026-08-20')
    window.history.replaceState(null, '', '/overview')
    render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={data}
        today="2026-08-20"
        typeIdByKey={{}}
        initialView="all"
        isScoped={false}
        filename="expired-monthly-history"
      />,
    )
    const labels = screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent)
    expect(labels.slice(0, 9)).toEqual(['LESC', 'Training', 'NBI', 'Police', 'Barangay', 'APE', 'Chest PA', 'Neuro-Psych', 'Drug Test'])
  })
})

describe('ExpiredHistoryTable year chips', () => {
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

  function renderTwoYears(initialYear?: string, today = '2027-02-10') {
    window.history.replaceState(null, '', '/overview')
    return render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={twoYears}
        today={today}
        typeIdByKey={{}}
        initialView="all"
        initialYear={initialYear}
        isScoped={false}
        filename="expired-monthly-history"
      />,
    )
  }

  it('shows year chips (group "Show year") defaulting to the year of today', () => {
    renderTwoYears()
    const group = screen.getByRole('group', { name: 'Show year' })
    const chips = within(group).getAllByRole('button')
    expect(chips.map((c) => c.textContent)).toEqual(['2026', '2027'])
    expect(chips[1]).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Document', expect.stringContaining('Jan 2027'), expect.stringContaining('Feb 2027'),
    ])
  })

  it('clicking 2026 shows only 2026 columns and writes ?hy=2026; the default year writes it too', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderTwoYears()
    await user.click(screen.getByRole('button', { name: '2026' }))
    expect(window.location.search).toBe('?hy=2026')
    expect(screen.getAllByRole('columnheader')).toHaveLength(3)
    expect(screen.getAllByRole('columnheader')[1]).toHaveTextContent('Nov 2026')
    await user.click(screen.getByRole('button', { name: '2027' }))
    expect(window.location.search).toBe('?hy=2027')
  })

  it('a default-year click is explicit: remounting from the written URL keeps the January KPI copy on that year', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    // today is January 2027, so the default chip (2027) differs from kpiSheetYear (2026).
    const jan = '2027-01-15'
    const first = renderTwoYears(undefined, jan)
    await user.click(screen.getByRole('button', { name: '2027' }))
    expect(new URLSearchParams(window.location.search).get('hy')).toBe('2027')
    first.unmount()
    // Reload / shared link: the page re-reads ?hy= and passes it down as explicit.
    const hy = new URLSearchParams(window.location.search).get('hy') ?? undefined
    render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={twoYears}
        today={jan}
        typeIdByKey={{}}
        initialView="all"
        initialYear={parseExpiredHistoryYear(hy, twoYears, jan)}
        initialYearExplicit={isExplicitExpiredHistoryYear(hy, twoYears)}
        isScoped={false}
        filename="expired-monthly-history"
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Copy for KPI sheet' }))
    await waitFor(() => expect(write).toHaveBeenCalledWith(buildKpiSheetClipboardText(twoYears, '2027')))
  })

  it('first Change cell of 2027 is the delta against Dec 2026; of 2026 it is a dash', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderTwoYears()
    const change = () => within(screen.getAllByRole('row').find((r) => within(r).queryByText('Change'))!)
      .getAllByRole('cell').map((c) => c.textContent)
    expect(change()).toEqual(['Change', '+3', '-1'])
    await user.click(screen.getByRole('button', { name: '2026' }))
    expect(change()).toEqual(['Change', '—', '+2'])
  })

  it('initialYear selects the year and composes with a narrowed doc view', async () => {
    const user = (await import('@testing-library/user-event')).default.setup()
    renderTwoYears('2026')
    expect(screen.getByRole('button', { name: '2026' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Drug test' }))
    const total = screen.getAllByRole('row').find((r) => within(r).queryByText('Total'))!
    expect(within(total).getAllByRole('cell').map((c) => c.textContent)).toEqual(['Total', '0', '0'])
  })

  it('renders the year group even with a single year', () => {
    render(
      <ExpiredHistoryTable
        label="Expired documents — monthly history"
        data={shapeExpiredHistory([], '2026-07-01', '2026-08-20')}
        today="2026-08-20"
        typeIdByKey={{}}
        initialView="all"
        isScoped={false}
        filename="x"
      />,
    )
    expect(within(screen.getByRole('group', { name: 'Show year' })).getAllByRole('button')).toHaveLength(1)
  })
})
