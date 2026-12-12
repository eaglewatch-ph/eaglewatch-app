// Phone layout of the Manhour Audits page (measured at 390px in the #1509 guide
// recapture): the sticky filter bar was ~690px tall and covered the list, and the
// site name on each audit card was cut off with an ellipsis. These assert the
// class/structure that fixes both; the real geometry is checked by
// e2e/phone-layout-1509.spec.ts.

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

vi.mock('../actions', () => ({ justifyViolation: vi.fn(), bulkJustifyAudit: vi.fn() }))

import { AuditsClient } from '../AuditsClient'
import type { AuditWithExtra, ViolationWithRelations } from '../page'

const SITE = 'McDonalds Ayala Triangle Gardens Tower 2 Drive-Thru Annex'

function violation(over: Partial<ViolationWithRelations> = {}): ViolationWithRelations {
  return {
    id: 'v-1', detachment_id: 'det-1', import_batch_id: 'b-1', status: 'pending',
    supervisor_response: null, guard_id: 'g-1', violation_type: 'no_time_in',
    violation_data: {}, work_date: '2026-10-02', shift: 'DS', supervisor_responded_at: null,
    employee_name: 'Synthetic Guard', employee_code: 'EW-0001', detachment_name: SITE,
    payrollPeriodCode: '1026A', payrollPeriodStart: '2026-10-01', payrollPeriodEnd: '2026-10-15',
    ...over,
  }
}

function audit(): AuditWithExtra {
  return {
    batchId: 'b-1', detachmentId: 'det-1', periodStart: '2026-10-01', periodEnd: '2026-10-15',
    reconciledAt: null, violations: [violation()], awaitingCount: 1, respondedCount: 0, isPresent: true,
    detachmentName: SITE, slaHours: 72, isOverdue: false, darByKey: {}, bioByKey: {},
    batchLabel: 'Batch 3', payrollPeriodCodes: ['1026A'], payrollPeriodStart: '2026-10-01',
    payrollPeriodEnd: '2026-10-15',
  }
}

function renderPage() {
  return render(<AuditsClient presentAudits={[audit()]} pastAudits={[]} slaHours={72} />)
}

describe('<AuditsClient> phone layout', () => {
  it('renders the Audits/Trends nav as the first child of the page-width root, with no margin of its own', () => {
    const { container } = render(
      <AuditsClient presentAudits={[audit()]} pastAudits={[]} slaHours={72}
        nav={<nav data-testid="audits-tabs" className="flex w-fit">tabs</nav>} />,
    )
    const root = container.firstElementChild!
    expect(root.className).toContain('max-w-')
    const nav = screen.getByTestId('audits-tabs')
    expect(root.firstElementChild).toBe(nav)
    expect(nav.className).not.toMatch(/\bmb-/)
  })

  it('the filter bar only sticks from sm up (on a phone it flows with the page)', () => {
    renderPage()
    const bar = screen.getByTestId('audit-filter-bar')
    expect(bar.className).toContain('sm:sticky')
    expect(bar.className.split(/\s+/)).not.toContain('sticky')
  })

  it('period / shift / type controls are collapsed behind a Filters toggle by default', () => {
    const { container } = renderPage()
    const toggle = screen.getByRole('button', { name: 'Filters' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.className).toContain('sm:hidden')
    for (const id of ['audit-filter-controls', 'audit-type-chips']) {
      const el = container.querySelector(`#${id}`)!
      // `hidden` below sm, shown again at sm+ (display:contents / flex)
      expect(el.className.split(/\s+/)).toContain('hidden')
      expect(el.className).toMatch(/sm:(contents|flex)/)
    }
  })

  it('tapping Filters reveals the controls, and tapping again hides them', () => {
    const { container } = renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    const toggle = screen.getByRole('button', { name: 'Hide filters' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    for (const id of ['audit-filter-controls', 'audit-type-chips']) {
      const cls = container.querySelector(`#${id}`)!.className.split(/\s+/)
      expect(cls).toContain('flex')
      expect(cls).not.toContain('hidden')
    }
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('shows how many collapsed filters are active on the toggle', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    fireEvent.click(screen.getByRole('radio', { name: 'DS' }))
    expect(screen.getByRole('button', { name: /Hide filters/ })).toHaveTextContent('1')
  })

  it('the phone stack is compact below sm and restores the old values from sm up', () => {
    const { container } = renderPage()
    const has = (el: Element, ...c: string[]) => c.forEach((x) => expect(el.className.split(/\s+/)).toContain(x))
    has(screen.getByTestId('audit-filter-bar'), 'p-3', 'space-y-2', 'sm:p-4', 'sm:space-y-3')
    has(container.firstElementChild!, 'py-2', 'space-y-3', 'sm:py-4', 'sm:space-y-5')
    // the long subtitle sentence is hidden on a phone; the SLA line stays
    const lead = screen.getByText(/Crosscheck discrepancies across all your covered detachments/)
    has(lead, 'hidden', 'sm:inline')
    expect(screen.getByText(/Response SLA: 72h from reconciliation/)).toBeInTheDocument()
    expect(screen.getAllByTestId('audit-card')).toHaveLength(1)
  })

  it('the audit card site name wraps and carries the full name as a title', () => {
    renderPage()
    const name = screen.getByText(SITE, { selector: 'div.font-semibold' })
    expect(name.className.split(/\s+/)).not.toContain('truncate')
    expect(name.className).toContain('break-words')
    expect(name).toHaveAttribute('title', SITE)
  })
})
