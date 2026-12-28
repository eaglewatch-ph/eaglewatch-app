import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'

const load = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dmc/cell-compliance-action', () => ({ loadDtrCellCompliance: load }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import CellComplianceSection from '../CellComplianceSection'

const props = { surface: 'reports-sa' as const, detachmentId: 'det-1', guardId: 'g-1', date: '2026-10-05' }
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('CellComplianceSection', () => {
  it('a failed load shows the fixed retry text, never the action\'s own error text (h34)', async () => {
    load.mockResolvedValue({ error: 'SECRET internal detail' })
    render(<CellComplianceSection {...props} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Loading the store and compliance details failed')
    expect(screen.queryByText(/SECRET/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('shows hours, manhours, violations, UIR link, and highlights the guard\'s own shift', async () => {
    load.mockResolvedValue({
      ok: true,
      data: {
        duty: { ds: { range: '7AM-7PM', hours: 12, count: 2 }, ns: { range: '7PM-7AM', hours: 12, count: 1 }, manhoursText: '2 DS × 12h + 1 NS × 12h = 36 manhours' },
        ownShift: 'NS',
        violations: [{ kind: 'late_start', text: 'Late by 20 min (started 7:20 PM, store start 7:00 PM)' }],
        lateStartUnchecked: false,
        uir: { state: 'lacking', filed: 1, uirs: [{ id: 'u-1', ref: 'UIR-1', status: 'for_revision' }] },
      },
    })
    render(<CellComplianceSection {...props} />)
    await waitFor(() => expect(screen.getByText('2 DS × 12h + 1 NS × 12h = 36 manhours')).toBeInTheDocument())
    expect(screen.getByText(/Late by 20 min/)).toBeInTheDocument()
    expect(screen.getByText('NS').closest('li')).toHaveTextContent("guard's shift")
    expect(screen.getByText('DS').closest('li')).not.toHaveTextContent("guard's shift")
    expect(screen.getByRole('link', { name: 'UIR-1' })).toHaveAttribute('href', '/dashboard/reports/securityassistant/uir/u-1')
    expect(screen.getByText(/UIR lacking: 1 of 2 filed/)).toBeInTheDocument()
  })

  it('does not print an all-clear violations line right above a UIR shortfall (it says sound-off violations only)', async () => {
    load.mockResolvedValue({
      ok: true,
      data: {
        duty: { ds: { range: '7AM-7PM', hours: 12, count: 1 }, ns: null, manhoursText: '1 DS × 12h = 12 manhours' },
        ownShift: 'DS',
        violations: [],
        uir: { state: 'lacking', filed: 0, uirs: [] },
      },
    })
    render(<CellComplianceSection {...props} />)
    await waitFor(() => expect(screen.getByText(/UIR lacking: 0 of 2 filed/)).toBeInTheDocument())
    expect(screen.queryByText('No violations on this date.')).toBeNull()
    expect(screen.getByText('No sound-off violations on this date.')).toBeInTheDocument()
  })

  it('a report counted but not listed shows as "1 more counted", claiming no site, never as "No UIRs filed"', async () => {
    load.mockResolvedValue({
      ok: true,
      data: {
        duty: { ds: null, ns: null, manhoursText: null }, ownShift: null, violations: [], lateStartUnchecked: false,
        uir: { state: 'lacking', filed: 1, elsewhere: 1, uirs: [] },
      },
    })
    render(<CellComplianceSection {...props} />)
    expect(await screen.findByText('1 more counted for this day, not listed here (another site, or filed on another duty day).')).toBeInTheDocument()
    expect(screen.queryByText('No UIRs filed for this duty date.')).toBeNull()
  })

  it('a store without saved shift times shows the neutral "not checked" line beside the all-clear, and a store with them does not', async () => {
    const data = (lateStartUnchecked: boolean) => ({
      ok: true,
      data: {
        duty: { ds: { range: '7AM-7PM', hours: 12, count: 1 }, ns: null, manhoursText: '1 DS × 12h = 12 manhours' },
        ownShift: 'DS', violations: [], lateStartUnchecked, uir: { state: 'not_required', filed: 0, uirs: [] },
      },
    })
    load.mockResolvedValue(data(true))
    render(<CellComplianceSection {...props} />)
    expect(await screen.findByText(/Shift times not saved for this store/)).toHaveTextContent("Late start isn't checked. Save them on the Sound-off tab, or ask an admin to.")
    expect(screen.getByText('No sound-off violations on this date.')).toBeInTheDocument()
    cleanup()
    load.mockResolvedValue(data(false))
    render(<CellComplianceSection {...props} />)
    await waitFor(() => expect(screen.getByText('No sound-off violations on this date.')).toBeInTheDocument())
    expect(screen.queryByText(/Shift times not saved/)).toBeNull()
  })
})
