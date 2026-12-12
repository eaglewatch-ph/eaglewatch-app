import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within, fireEvent } from '@testing-library/react'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/compliance',
  useSearchParams: () => new URLSearchParams(),
}))

import UirComplianceDashboard from '../UirComplianceDashboard'
import { DUTY_DAY_RULE_TEXT } from '@/lib/uir/duty-day-note'

afterEach(cleanup)

const row = (id: string, uir_count: number) => ({
  guard_id: id, full_name: `Guard ${id}`, guard_code: `C-${id}`, store_id: 's1', store_name: 'Store 1',
  detachment_id: null, detachment_name: null, report_date: '2026-11-03', uir_count,
})

// The board speaks the same words as the queue's "No UIR" card and modal: "No UIR", "1 of 2", the duty-day rule.
describe('UirComplianceDashboard wording', () => {
  const renderIt = () => render(
    <UirComplianceDashboard rows={[row('a', 0), row('b', 1), row('c', 2)]} stores={[]} isAdmin defaultDate="2026-11-03" sas={[]}
      storeToSaName={{}} detachmentToSaName={{}} basePath="/dashboard/reports/securityassistant/uir" />,
  )
  it('tallies and badges say "No UIR" and "1 of 2" (not "Shortfall")', () => {
    renderIt()
    expect(screen.getByText('No UIR', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByText('1 of 2', { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText(/Shortfall/)).toBeNull()
    expect(screen.getAllByText('No UIR').length).toBeGreaterThan(1) // card + badge
    expect(screen.getAllByText('1 of 2').length).toBeGreaterThan(1)
  })
  it('R1-F2: covered-site (view-only) rows are listed but stay out of the four tallies', () => {
    render(
      <UirComplianceDashboard rows={[row('a', 0), row('b', 1), row('c', 2), { ...row('v1', 0), view_only: true }, { ...row('v2', 2), view_only: true }]}
        stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}} basePath="/dashboard/reports/securityassistant/uir" />,
    )
    const tally = (label: string) => screen.getByText(label, { selector: 'p' }).parentElement!.textContent
    expect(tally('Total Guards On Duty')).toContain('3')
    expect(tally('Compliant')).toContain('1')
    expect(tally('No UIR')).toContain('1')
    expect(screen.getAllByRole('row')).toHaveLength(6) // header + all five rows still listed
  })
  it('the count column reads "n of 2" under "UIRs counted"', () => {
    renderIt()
    expect(screen.getByText('UIRs counted')).toBeInTheDocument()
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByText('0 of 2')).toBeInTheDocument()
    expect(within(rows[1]).getByText('1 of 2', { selector: 'td' })).toBeInTheDocument()
    expect(within(rows[2]).getByText('2 of 2')).toBeInTheDocument()
  })
  it('states the duty-day rule with the night shift 8 AM cut-off', () => {
    renderIt()
    expect(screen.getByText(DUTY_DAY_RULE_TEXT)).toBeInTheDocument()
    expect(DUTY_DAY_RULE_TEXT).toMatch(/Night shift: UIRs up to 8 AM count for the night before/)
  })
})

describe('UirComplianceDashboard UIRs required', () => {
  const PS = '/dashboard/reports/securityassistant/planet-sports/uir'
  it('a section with no required client shows its note in place of the board and keeps the date picker', () => {
    render(<UirComplianceDashboard rows={[]} stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}}
      basePath={PS} sectionKey="planet-sports" notRequiredNote="UIRs aren't required for Planet Sports." />)
    expect(screen.getByText("UIRs aren't required for Planet Sports.")).toBeInTheDocument()
    expect(screen.queryByText('Total Guards On Duty')).toBeNull()
    expect(document.querySelector('input[type="date"]')).not.toBeNull()
  })
  it('the date picker navigates under the section\'s own route, not the McDonald\'s one', () => {
    push.mockClear()
    render(<UirComplianceDashboard rows={[]} stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}}
      basePath={PS} sectionKey="planet-sports" notRequiredNote="x" />)
    fireEvent.change(document.querySelector('input[type="date"]')!, { target: { value: '2026-11-05' } })
    expect(push).toHaveBeenCalledWith(`${PS}/compliance?date=2026-11-05`)
  })
  it('the guard-history link opens the calendar in the same section', () => {
    render(<UirComplianceDashboard rows={[row('a', 0)]} stores={[]} isAdmin defaultDate="2026-11-03" sas={[]} storeToSaName={{}} detachmentToSaName={{}}
      basePath={PS} sectionKey="planet-sports" />)
    expect(document.querySelector('a[href="/dashboard/reports/securityassistant/uir/guards/a/history?section=planet-sports"]')).not.toBeNull()
  })
})
