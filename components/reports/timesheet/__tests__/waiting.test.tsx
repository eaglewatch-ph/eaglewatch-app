// Waiting for you: only somebody the server says may answer gets answer buttons.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { answer } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import type { FullView, ViewRequest } from '@/lib/timesheet/view'
import ToSettle from '../ToSettle'
import WaitingForYou from '../WaitingForYou'

vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions', () => ({ openStore: vi.fn() }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions', () => ({
  answer: vi.fn(), saveDays: vi.fn(), takeBack: vi.fn(),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

const request: ViewRequest = {
  id: 'q1', kind: 'over_order', date: '2026-12-01', shift: 'DS', guardId: null, status: 'open', reason: null, note: null,
  askedAt: '2026-12-01T20:00:00+08:00', by: 'office', mayAnswer: false, takeBack: false,
}
const view = (q: ViewRequest) =>
  ({
    id: 's1', halfStart: '2026-12-01', level: 'head_sa', canWrite: true, dates: ['2026-12-01'], lines: [], names: {}, shifts: [],
    period: null, usualShift: {}, print: 'print-0001', requests: [q],
  }) as unknown as FullView

afterEach(cleanup)

describe('an item the viewer may not answer', () => {
  it('has no answer button and names who can', () => {
    const { rerender } = render(<WaitingForYou view={view(request)} onStore={vi.fn()} />)
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText(/Head office answers/)).toBeInTheDocument()

    rerender(<WaitingForYou view={view({ ...request, mayAnswer: true })} onStore={vi.fn()} />)
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Not sure yet, hold' })).toBeInTheDocument()
  })
})

describe('a day sent up', () => {
  // Catches: the head SA's hours are not an ordered length, the server asks for a reason, and the box has none to pick.
  it('asks for the reason of hours that are not ordered, and sends it', async () => {
    const q = { ...request, id: 'q2', kind: 'sent_up' as const, guardId: 'g1', shift: null, by: 'head_sa' as const, mayAnswer: true }
    const data = {
      ...view(q), names: { g1: 'Alpha Guard' }, usualShift: { g1: 'DS' }, shifts: [{ date: '2026-12-01', shift: 'DS', lengths: [12], taken: 1, claimed: 0, waiting: 10 }],
      lines: [{ guardId: 'g1', days: [{ mark: 'waiting', kind: 'sent_up', held: 10, version: null, value: 'v10' }] }],
    } as unknown as FullView
    render(<WaitingForYou view={data} onStore={vi.fn()} />)
    const save = screen.getByRole('button', { name: 'Save these hours and close' })
    fireEvent.change(screen.getByLabelText('Hours worked'), { target: { value: '12' } })
    expect(save).toBeEnabled()
    expect(screen.queryByLabelText('Reason')).not.toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Hours worked'), { target: { value: '10' } })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'left_early' } })
    fireEvent.click(save)
    await waitFor(() => expect(vi.mocked(answer)).toHaveBeenCalled())
    expect(vi.mocked(answer).mock.calls[0][1]).toMatchObject({ answer: 'done', day: { hours: 10, shift: 'DS', reason: 'left_early' } })
  })
})

describe('a waiting item', () => {
  const waiting = (requestId: string | null, guardId: string | null) =>
    ({ kind: 'waiting' as const, date: '2026-12-01', guardId, shift: 'DS' as const, greyed: false, requestId })

  // Catches: one question listed twice, or a waiting day with no question in the view dropped from the page.
  it('is listed once, and stays under To settle when no question stands for it', () => {
    const data = {
      ...view(request), names: { g1: 'Alpha Guard' }, items: [waiting('q1', null), waiting(null, 'g1')], offers: [], silent: [], rounded: [], added: [], ownGuards: [],
    } as FullView
    render(<ToSettle view={data} onStore={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'To settle (1)' })).toBeInTheDocument()
    expect(screen.getByText('Alpha Guard')).toBeInTheDocument()
    expect(screen.getAllByText(/Head office answers/)).toHaveLength(1)
  })
})
