import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SubmittedCellForTest, buildSaPayrollMobileFields } from '@/app/dashboard/reports/admin/sa-payroll/queue-config'

const mobileFooter = (row: unknown) =>
  buildSaPayrollMobileFields({ todayPht: '2026-05-20', dispatch: () => {}, canReview: false, ownSaIds: [] })
    .footer!(row as never, undefined as never)

const base = {
  id: 'd1', queue_status: 'pending', sa_id: 'sa-1', sa_name: 'Claro', sa_guard_code: null, payroll_period_id: 'p1',
  period_code: '0926', period_start: '2026-05-01', period_end: '2026-05-15', period_deadline: null,
  total_mcdo_hours: 40, total_operation_hours: 40, total_admin_hours: 6.5, total_hours: 86.5,
  submitted_at: '2026-05-16T00:00:00Z', reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  provisional: null,
} as const

describe('queue pills', () => {
  it('changed → "Changed after submit" with old → new total', () => {
    render(<SubmittedCellForTest row={{ ...base, verification: { kind: 'changed', storedHours: 86.5, currentHours: 91 } } as never} todayPht="2026-05-20" />)
    expect(screen.getByText(/Changed after submit · 86.5h → 91.0h/)).toBeInTheDocument()
  })
  it('legacy → "Not verified"', () => {
    render(<SubmittedCellForTest row={{ ...base, verification: { kind: 'legacy' } } as never} todayPht="2026-05-20" />)
    expect(screen.getByText('Not verified')).toBeInTheDocument()
  })
  it("unavailable (couldn't re-check) → \"Not verified\", never a clean row", () => {
    render(<SubmittedCellForTest row={{ ...base, verification: { kind: 'unavailable' } } as never} todayPht="2026-05-20" />)
    expect(screen.getByText('Not verified')).toBeInTheDocument()
  })
  it('match (null) → no pill', () => {
    render(<SubmittedCellForTest row={{ ...base, verification: null } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/Changed after submit|Not verified/)).toBeNull()
  })
  it('only pending rows show the verification pill', () => {
    render(<SubmittedCellForTest row={{ ...base, queue_status: 'approved', verification: { kind: 'changed', storedHours: 1, currentHours: 2 } } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/Changed after submit/)).toBeNull()
  })
  it('draft with a refused Submit → pill linking to the SA payroll on the canonical period', () => {
    render(<SubmittedCellForTest row={{ ...base, queue_status: 'draft', submitted_at: null, refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-canon' } } as never} todayPht="2026-05-20" />)
    const link = screen.getByRole('link', { name: /Submit refused · 2 open/ })
    expect(link).toHaveAttribute('href', '/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-canon')
  })
  it('the refusal pill title says what was refused and points at the Open duties tab (open count, singular, still-on-duty, unknown count)', () => {
    const titleFor = (openDutyCount: number | null) => {
      const { unmount } = render(<SubmittedCellForTest row={{ ...base, queue_status: 'draft', submitted_at: null, refusedSubmit: { at: '2026-05-16T02:00:00Z', openDutyCount, href: '/x' } } as never} todayPht="2026-05-20" />)
      const t = screen.getByRole('link', { name: /Submit refused/ }).getAttribute('title')
      unmount()
      return t
    }
    expect(titleFor(2)).toMatch(/^The SA tried to submit .+ and was refused: 2 incomplete duties\. Open the Open duties tab to see which\.$/)
    expect(titleFor(1)).toContain('refused: 1 incomplete duty.')
    expect(titleFor(0)).toContain('refused: still on duty (Start under 24h old, no End yet).')
    expect(titleFor(null)).toContain('refused: some incomplete duties.')
  })
  it('draft with no refusal → no refusal pill', () => {
    render(<SubmittedCellForTest row={{ ...base, queue_status: 'draft', submitted_at: null, refusedSubmit: null } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/Submit refused/)).toBeNull()
  })
})

describe('refusals unknown marker (audit history unreadable)', () => {
  const draft = { ...base, queue_status: 'draft', submitted_at: null }
  it('draft with refusalsUnavailable → "Refusals unknown"', () => {
    render(<SubmittedCellForTest row={{ ...draft, refusalsUnavailable: true } as never} todayPht="2026-05-20" />)
    expect(screen.getByText('Refusals unknown')).toBeInTheDocument()
  })
  it('draft with a known history (flag false) → no marker', () => {
    render(<SubmittedCellForTest row={{ ...draft, refusalsUnavailable: false } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText('Refusals unknown')).toBeNull()
  })
  it('never on a submitted row', () => {
    render(<SubmittedCellForTest row={{ ...base, refusalsUnavailable: true } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText('Refusals unknown')).toBeNull()
  })
})

describe('mobile card footer carries the same pills', () => {
  const refused = { at: '2026-05-16T02:00:00Z', openDutyCount: 2, href: '/p?sa=sa-1' }
  it('pending + changed → "Changed after submit"; pending + unavailable → "Not verified"', () => {
    render(<>{mobileFooter({ ...base, verification: { kind: 'changed', storedHours: 86.5, currentHours: 91 } })}</>)
    expect(screen.getByText(/Changed after submit · 86.5h → 91.0h/)).toBeInTheDocument()
  })
  it('pending + unavailable → "Not verified"', () => {
    render(<>{mobileFooter({ ...base, verification: { kind: 'unavailable' } })}</>)
    expect(screen.getByText('Not verified')).toBeInTheDocument()
  })
  it('draft + refusal → link; draft + unknown history → "Refusals unknown"', () => {
    const d = { ...base, queue_status: 'draft', submitted_at: null }
    const { unmount } = render(<>{mobileFooter({ ...d, refusedSubmit: refused })}</>)
    expect(screen.getByRole('link', { name: /Submit refused · 2 open/ })).toHaveAttribute('href', '/p?sa=sa-1')
    unmount()
    render(<>{mobileFooter({ ...d, refusalsUnavailable: true })}</>)
    expect(screen.getByText('Refusals unknown')).toBeInTheDocument()
  })
})

describe('on duty now (a Start under 24h old is not an open duty)', () => {
  const draft = { ...base, queue_status: 'draft', submitted_at: null }
  const onDuty = { mcdo: 0, operation: 0, admin: 0, total: 0, openDuties: 0, onDutyNowAt: '2026-05-19T23:02:00Z' } // 7:02 AM PHT
  it('draft: shows the green pill and NO open-duties badge', () => {
    render(<SubmittedCellForTest row={{ ...draft, provisional: onDuty } as never} todayPht="2026-05-20" />)
    expect(screen.getByTestId('on-duty-now-pill')).toHaveTextContent('On duty now · since May 20, 7:02 AM')
    expect(screen.queryByText(/open dut/)).toBeNull()
  })
  it('draft: a real open duty keeps its badge next to the pill', () => {
    render(<SubmittedCellForTest row={{ ...draft, provisional: { ...onDuty, openDuties: 2 } } as never} todayPht="2026-05-20" />)
    expect(screen.getByText('2 open duties')).toBeInTheDocument()
    expect(screen.getByTestId('on-duty-now-pill')).toBeInTheDocument()
  })
  it('no on-duty start and no open duties → neither', () => {
    render(<SubmittedCellForTest row={{ ...draft, provisional: { ...onDuty, onDutyNowAt: null } } as never} todayPht="2026-05-20" />)
    expect(screen.queryByTestId('on-duty-now-pill')).toBeNull()
    expect(screen.queryByText(/open dut/)).toBeNull()
  })
  it('mobile footer carries the pill too', () => {
    render(<>{mobileFooter({ ...draft, provisional: onDuty })}</>)
    expect(screen.getByTestId('on-duty-now-pill')).toBeInTheDocument()
  })
  it('a refusal while only on duty reads "on duty", not "0 open"', () => {
    render(<SubmittedCellForTest row={{ ...draft, refusedSubmit: { at: '2026-05-20T01:00:00Z', openDutyCount: 0, href: '/p' } } as never} todayPht="2026-05-20" />)
    expect(screen.getByRole('link', { name: 'Submit refused · on duty' })).toBeInTheDocument()
  })
})

describe('waiting correction requests', () => {
  const waiting = { count: 1, href: '/dashboard/reports/admin/sa-payroll/corrections?sa=sa-1&status=requested' }
  it('a submitted row shows "Fix requested" as a link to the Corrections tab filtered by SA', () => {
    render(<SubmittedCellForTest row={{ ...base, pendingCorrections: waiting } as never} todayPht="2026-05-20" />)
    expect(screen.getByRole('link', { name: 'Fix requested' })).toHaveAttribute('href', waiting.href)
  })
  it('a draft row shows it too, and several read "2 fixes requested"', () => {
    render(<SubmittedCellForTest row={{ ...base, queue_status: 'draft', submitted_at: null, pendingCorrections: { ...waiting, count: 2 } } as never} todayPht="2026-05-20" />)
    expect(screen.getByRole('link', { name: '2 fixes requested' })).toHaveAttribute('href', waiting.href)
  })
  it('the mobile footer carries it', () => {
    render(<>{mobileFooter({ ...base, pendingCorrections: waiting })}</>)
    expect(screen.getByRole('link', { name: 'Fix requested' })).toBeInTheDocument()
  })
  it('null → nothing extra; unavailable → no pill per row (the page shows one line)', () => {
    const { unmount } = render(<SubmittedCellForTest row={{ ...base, pendingCorrections: null } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/fix(es)? requested/i)).toBeNull()
    unmount()
    render(<SubmittedCellForTest row={{ ...base, pendingCorrections: null, pendingUnavailable: true } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/fix(es)? requested|Couldn/i)).toBeNull()
  })
})

describe('fix applied pill', () => {
  it('several applied fixes read "2 fixes applied" and link to the DMC fixes card', () => {
    render(<SubmittedCellForTest row={{ ...base, fixesApplied: 2, fixesUnavailable: false } as never} todayPht="2026-05-20" />)
    const link = screen.getByRole('link', { name: '2 fixes applied' })
    expect(link.getAttribute('href')).toMatch(/\/d1#fixes$/)
  })
  it('one reads "Fix applied", on any row status', () => {
    render(<SubmittedCellForTest row={{ ...base, queue_status: 'approved', fixesApplied: 1, fixesUnavailable: false } as never} todayPht="2026-05-20" />)
    expect(screen.getByRole('link', { name: 'Fix applied' })).toBeInTheDocument()
  })
  it('the mobile footer carries it', () => {
    render(<>{mobileFooter({ ...base, fixesApplied: 1, fixesUnavailable: false })}</>)
    expect(screen.getByRole('link', { name: 'Fix applied' })).toHaveAttribute('href', expect.stringMatching(/\/d1#fixes$/))
  })
  it('zero -> no pill; unavailable -> no pill even with a count; a row without the fields -> no pill', () => {
    const { unmount } = render(<SubmittedCellForTest row={{ ...base, fixesApplied: 0, fixesUnavailable: false } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/fix(es)? applied/i)).toBeNull()
    unmount()
    const second = render(<SubmittedCellForTest row={{ ...base, fixesApplied: 2, fixesUnavailable: true } as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/fix(es)? applied/i)).toBeNull()
    second.unmount()
    render(<SubmittedCellForTest row={base as never} todayPht="2026-05-20" />)
    expect(screen.queryByText(/fix(es)? applied/i)).toBeNull()
  })
})

describe('Submitted early pill', () => {
  // Submitted Nov 4 (PHT) for a period that ended Nov 15.
  const early = { ...base, period_start: '2026-11-01', period_end: '2026-11-15', submitted_at: '2026-11-04T02:00:00Z', verification: null }
  it('shows on an early submitted row, naming both dates in PHT', () => {
    render(<SubmittedCellForTest row={early as never} todayPht="2026-11-20" />)
    const pill = screen.getByText('Submitted early')
    expect(pill.getAttribute('title')).toBe('Submitted on Nov 4, 2026, before this period ended on Nov 15, 2026. Later duties may be missing. Check with the SA.')
  })
  it('dates the title in PHT: 16:00Z on the 3rd is Nov 4 in Manila', () => {
    render(<SubmittedCellForTest row={{ ...early, submitted_at: '2026-11-03T16:00:00Z' } as never} todayPht="2026-11-20" />)
    expect(screen.getByText('Submitted early').getAttribute('title')).toContain('Submitted on Nov 4, 2026,')
  })
  it('shows on decided rows too', () => {
    render(<SubmittedCellForTest row={{ ...early, queue_status: 'approved' } as never} todayPht="2026-11-20" />)
    expect(screen.getByText('Submitted early')).toBeInTheDocument()
  })
  it('not shown on an on-time submit or a draft', () => {
    const { unmount } = render(<SubmittedCellForTest row={{ ...early, submitted_at: '2026-11-15T10:00:00Z' } as never} todayPht="2026-11-20" />)
    expect(screen.queryByText('Submitted early')).toBeNull()
    unmount()
    render(<SubmittedCellForTest row={{ ...early, queue_status: 'draft', submitted_at: null } as never} todayPht="2026-11-20" />)
    expect(screen.queryByText('Submitted early')).toBeNull()
  })
  it('the mobile card carries it too, and not for an on-time row', () => {
    const { unmount } = render(<>{mobileFooter(early)}</>)
    expect(screen.getByText('Submitted early')).toBeInTheDocument()
    unmount()
    render(<>{mobileFooter({ ...early, submitted_at: '2026-11-15T10:00:00Z' })}</>)
    expect(screen.queryByText('Submitted early')).toBeNull()
  })
})
