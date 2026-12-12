import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// The promise line on a pending Renewals row: the promise text and its overdue styling, and the HR control that opens the dialog.
const m = vi.hoisted(() => ({ refresh: vi.fn(), set: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/promise-actions', () => ({ setSubmissionPromise: m.set }))

import SubmissionPromiseLine, { type SubmissionPromiseInfo } from '../SubmissionPromiseLine'

const info = (over: Partial<SubmissionPromiseInfo> = {}): SubmissionPromiseInfo => ({
  submissionId: 's1', guardName: 'Juan Cruz', docLabel: 'NBI Clearance', promisedBy: '2026-11-12', kind: 'will_submit', collectedOn: null, promiserRole: 'guard', ...over,
})
beforeEach(() => { vi.resetAllMocks(); m.set.mockResolvedValue({ ok: true, data: {} }) })

describe('SubmissionPromiseLine', () => {
  it('shows the promised date in plain styling before the day passes', () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-09" canEdit={false} />)
    const el = screen.getByText(/Hard copy due Nov 12/)
    expect(el.getAttribute('data-overdue')).toBe('false')
    expect(el.textContent).toContain('(the guard)')
  })
  it('turns red and says overdue once the promised day is before today', () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-13" canEdit={false} />)
    const el = screen.getByText(/Hard copy due Nov 12/)
    expect(el.getAttribute('data-overdue')).toBe('true')
    expect(el.className).toContain('text-red-700')
    expect(el.textContent).toContain('past due date')
  })
  it('the promised day itself is not yet overdue', () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-12" canEdit={false} />)
    expect(screen.getByText(/Hard copy due/).getAttribute('data-overdue')).toBe('false')
  })
  it('a supervisor-held original shows possession, never an overdue promise', () => {
    render(<SubmissionPromiseLine info={info({ kind: 'collected', collectedOn: '2026-11-08', promiserRole: 'supervisor' })} today="2026-11-30" canEdit={false} />)
    expect(screen.getByText(/Original with a supervisor since Nov 8/)).toBeTruthy()
    expect(screen.queryByText(/overdue/)).toBeNull()
  })
  it('renders nothing without a promise for a read-only viewer; HR gets Set promise', () => {
    const { container, unmount } = render(<SubmissionPromiseLine info={info({ promisedBy: null, kind: null, promiserRole: null })} today="2026-11-09" canEdit={false} />)
    expect(container.textContent).toBe('')
    unmount()
    render(<SubmissionPromiseLine info={info({ promisedBy: null, kind: null, promiserRole: null })} today="2026-11-09" canEdit />)
    expect(screen.getByRole('button', { name: /Set hard-copy due date for Juan Cruz NBI Clearance/ })).toBeTruthy()
  })
  it('HR Change promise opens the dialog seeded with the current date and saves through setSubmissionPromise', async () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-09" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: /Change hard-copy due date/ }))
    const input = await screen.findByLabelText('Guard will hand in the original by')
    expect((input as HTMLInputElement).value).toBe('2026-11-12')
    fireEvent.change(input, { target: { value: '2026-11-15' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await vi.waitFor(() => expect(m.set).toHaveBeenCalled())
    expect(m.set.mock.calls[0][0]).toMatchObject({ submissionId: 's1', promisedBy: '2026-11-15' })
  })
  it('a read-only viewer gets no control at all', () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-09" canEdit={false} />)
    expect(screen.queryByRole('button')).toBeNull()
  })

  // Desktop 1280: the Submitted cell is whitespace-nowrap, so the promise sentence must wrap itself under the date (else the table
  // outgrew its scroller and SCAN / Approve / Edit / Reject went off-screen).
  it('wraps the promise sentence inside the nowrap Submitted cell instead of widening it', () => {
    render(<SubmissionPromiseLine info={info()} today="2026-11-09" canEdit />)
    const cls = screen.getByTestId('submission-promise-line').className.split(/\s+/)
    expect(cls).toEqual(expect.arrayContaining(['whitespace-normal', 'break-words']))
    expect(cls.some((c) => /^max-w-/.test(c))).toBe(true)
  })
  it.each([
    ['guard', 'Guard will hand in the original by'],
    [null, 'Guard will hand in the original by'],
    ['supervisor', 'Supervisor will hand in the original by'],
    ['hr', 'Original due by (set by HR on the guard’s behalf)'],
  ])('the dialog field label follows the promiser (%s) like the row suffix does', async (role, label) => {
    render(<SubmissionPromiseLine info={info({ promiserRole: role })} today="2026-11-09" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: /Change hard-copy due date/ }))
    expect(await screen.findByLabelText(label)).toBeTruthy()
    expect(screen.queryByTestId('promise-role-note')).toBeNull()   // the promiser is kept, so there is nothing to warn about
  })
  // Accountable = promiser: a date-only change names NO promiser (the server keeps the stored one); only a NEW promise defaults to the guard.
  it.each(['guard', 'supervisor', 'hr'])('changing the date of a %s promise sends no promiser, so the server keeps theirs', async (role) => {
    render(<SubmissionPromiseLine info={info({ promiserRole: role })} today="2026-11-09" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: /Change hard-copy due date/ }))
    fireEvent.change(await screen.findByLabelText(/hand in the original by|Original due by/), { target: { value: '2026-11-15' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await vi.waitFor(() => expect(m.set).toHaveBeenCalled())
    expect(m.set.mock.calls[0][0]).toMatchObject({ submissionId: 's1', promisedBy: '2026-11-15' })
    expect('promiser' in m.set.mock.calls[0][0]).toBe(false)
  })
  it('a NEW promise (none on the row yet) is recorded as the guard’s', async () => {
    render(<SubmissionPromiseLine info={info({ promisedBy: null, kind: null, promiserRole: null })} today="2026-11-09" canEdit />)
    fireEvent.click(screen.getByRole('button', { name: /Set hard-copy due date/ }))
    fireEvent.change(await screen.findByLabelText('Guard will hand in the original by'), { target: { value: '2026-11-15' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save/ }))
    await vi.waitFor(() => expect(m.set).toHaveBeenCalled())
    expect(m.set.mock.calls[0][0]).toMatchObject({ promisedBy: '2026-11-15', promiser: { role: 'guard' } })
  })
})
