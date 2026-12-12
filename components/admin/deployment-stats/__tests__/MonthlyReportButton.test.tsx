import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
const h = vi.hoisted(() => ({ emailMonthlyPdfToMe: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('@/app/dashboard/admin/deployment/statistics/monthly-pdf/actions', () => ({ emailMonthlyPdfToMe: h.emailMonthlyPdfToMe }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: h.breadcrumb }))

import { MonthlyReportButton, defaultReportMonth } from '../MonthlyReportButton'

const MONTHS = [
  { value: '2026-11', label: 'November 2026 (so far)' },
  { value: '2026-10', label: 'October 2026' },
  { value: '2026-09', label: 'September 2026' },
]

const DEPARTMENTS = [
  { value: 'deployment', label: 'Deployment KPIs' },
  { value: 'discipline', label: 'Discipline KPIs' },
  { value: 'hr', label: 'HR KPIs' },
  { value: 'accounting', label: 'Accounting KPIs' },
  { value: 'operations', label: 'Operations KPIs' },
]

afterEach(cleanup)
beforeEach(() => { vi.clearAllMocks() })

describe('MonthlyReportButton', () => {
  it('links to the Past digests page beside the download button', () => {
    render(<MonthlyReportButton months={MONTHS} />)
    expect(screen.getByRole('link', { name: /past digests/i }).getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/digests')
  })

  it('defaults to the last complete month, not the month so far', () => {
    expect(defaultReportMonth(MONTHS)).toBe('2026-10')
    render(<MonthlyReportButton months={MONTHS} />)
    const link = screen.getByRole('link', { name: /download monthly pdf/i })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-10')
    // New tab, no `download`: the route's own error pages (403 / 400 / 500) must be shown, not handed to the download manager.
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener')
    expect(link.hasAttribute('download')).toBe(false)
  })

  it('the link follows the chosen month', () => {
    render(<MonthlyReportButton months={MONTHS} />)
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-09' } })
    expect(screen.getByRole('link', { name: /download monthly pdf/i }).getAttribute('href')).toBe(
      '/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-09',
    )
  })

  it('a scope select defaults to the whole report and adds &dept= when a department is chosen', () => {
    render(<MonthlyReportButton months={MONTHS} departments={DEPARTMENTS} />)
    const scope = screen.getByLabelText('Report scope') as HTMLSelectElement
    expect(Array.from(scope.options).map((o) => o.textContent)).toEqual([
      'Whole report', 'Deployment KPIs', 'Discipline KPIs', 'HR KPIs', 'Accounting KPIs', 'Operations KPIs',
    ])
    const link = () => screen.getByRole('link', { name: /download monthly pdf/i })
    expect(link().getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-10')
    fireEvent.change(scope, { target: { value: 'hr' } })
    expect(link().getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-10&dept=hr')
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-09' } })
    expect(link().getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-09&dept=hr')
    fireEvent.change(scope, { target: { value: '' } })
    expect(link().getAttribute('href')).toBe('/dashboard/admin/deployment/statistics/monthly-pdf?month=2026-09')
  })

  describe('Email me this PDF', () => {
    const click = () => fireEvent.click(screen.getByRole('button', { name: /email me this pdf/i }))

    it('sends the chosen month and scope, shows Sending… while busy, then the result line', async () => {
      let resolve!: (v: unknown) => void
      h.emailMonthlyPdfToMe.mockReturnValue(new Promise((r) => { resolve = r }))
      render(<MonthlyReportButton months={MONTHS} departments={DEPARTMENTS} />)
      fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-09' } })
      fireEvent.change(screen.getByLabelText('Report scope'), { target: { value: 'hr' } })
      click()
      expect(h.emailMonthlyPdfToMe).toHaveBeenCalledWith({ month: '2026-09', dept: 'hr' })
      const busy = screen.getByRole('button', { name: /sending/i }) as HTMLButtonElement
      expect(busy.disabled).toBe(true)
      await act(async () => { resolve({ ok: true, data: { to: 'self' } }) })
      expect(screen.getByRole('status').textContent).toBe('Sent to your email.')
      expect((screen.getByRole('button', { name: /email me this pdf/i }) as HTMLButtonElement).disabled).toBe(false)
    })

    it('whole report sends dept null', async () => {
      h.emailMonthlyPdfToMe.mockResolvedValue({ ok: true, data: { to: 'self' } })
      render(<MonthlyReportButton months={MONTHS} />)
      await act(async () => { click() })
      expect(h.emailMonthlyPdfToMe).toHaveBeenCalledWith({ month: '2026-10', dept: null })
    })

    it('shows the action\'s error text', async () => {
      h.emailMonthlyPdfToMe.mockResolvedValue({ error: 'You asked for a copy a moment ago. Try again in a few minutes.' })
      render(<MonthlyReportButton months={MONTHS} />)
      await act(async () => { click() })
      expect(screen.getByRole('alert').textContent).toBe('You asked for a copy a moment ago. Try again in a few minutes.')
    })

    it('a rejected action shows fixed retry text (not the exception) and leaves a breadcrumb', async () => {
      h.emailMonthlyPdfToMe.mockRejectedValue(new Error('internal stack detail'))
      render(<MonthlyReportButton months={MONTHS} />)
      await act(async () => { click() })
      expect(screen.getByRole('alert').textContent).toBe("Couldn't send the PDF. Try again in a minute.")
      expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'deployment-stats:monthly-pdf-email')
    })

    it('clears the previous result when the month changes', async () => {
      h.emailMonthlyPdfToMe.mockResolvedValue({ ok: true, data: { to: 'self' } })
      render(<MonthlyReportButton months={MONTHS} />)
      await act(async () => { click() })
      expect(screen.getByRole('status')).toBeTruthy()
      fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2026-09' } })
      expect(screen.queryByRole('status')).toBeNull()
    })
  })

  it('renders nothing without months', () => {
    const { container } = render(<MonthlyReportButton months={[]} />)
    expect(container.innerHTML).toBe('')
  })
})
