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

describe('a sent-up day with nothing behind it', () => {
  // Catches: "Save these hours and close" is always refused, because the form never asks how the guard is known to have worked.
  it('asks how the guard is known to have worked, holds the save until then, and sends it', async () => {
    const q = { ...request, id: 'q2', kind: 'sent_up' as const, guardId: 'g1', shift: null, by: 'head_sa' as const, mayAnswer: true }
    const data = {
      ...view(q), names: { g1: 'Alpha Guard' }, usualShift: { g1: 'DS' }, shifts: [{ date: '2026-12-01', shift: 'DS', lengths: [12], taken: 0, claimed: 0, waiting: 0 }],
      lines: [{ guardId: 'g1', days: [{ mark: 'waiting', kind: 'sent_up', version: null, value: 'waiting sent_up ', unbacked: true }] }],
    } as unknown as FullView
    render(<WaitingForYou view={data} onStore={vi.fn()} />)
    const save = screen.getByRole('button', { name: 'Save these hours and close' })
    fireEvent.change(screen.getByLabelText('Hours worked'), { target: { value: '12' } })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('How do you know this guard worked?'), { target: { value: 'other' } })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Synthetic call log' } })
    fireEvent.click(save)
    await waitFor(() => expect(vi.mocked(answer).mock.lastCall?.[1]).toMatchObject({ answer: 'done', day: { knownBy: 'other', note: 'Synthetic call log' } }))
  })
})

describe('what a question lists', () => {
  const card = { ...request, id: 'q4', mayAnswer: true }
  const waits = (needs: string[], shift = 'DS') => ({ mark: 'waiting', kind: needs[0] ?? 'sent_up', waitsFor: { needs, shift } })
  const data = (q: ViewRequest) =>
    ({
      ...view(q), dates: ['2026-12-01', '2026-12-02'],
      names: { g1: 'Alpha Guard', g2: 'Bravo Guard', g3: 'Charlie Guard', g4: 'Delta Guard' },
      lines: [
        { guardId: 'g1', days: [waits(['over_order']), { mark: 'blank' }] },
        { guardId: 'g2', days: [waits(['over_order'], 'NS'), { mark: 'blank' }] },
        { guardId: 'g3', days: [{ mark: 'waiting', kind: 'sent_up' }, { mark: 'blank' }] },
        { guardId: 'g4', days: [{ mark: 'waiting', kind: 'sent_up' }, waits(['repeat_fill'])] },
      ],
    }) as unknown as FullView
  const listed = () => screen.queryAllByText(/ Guard, Dec/).map((el) => el.textContent)

  // Catches: head office is shown guards that Approve and Refuse do not touch.
  it('lists only the days its answer changes', () => {
    const { unmount } = render(<WaitingForYou view={data(card)} onStore={vi.fn()} />)
    expect(listed()).toEqual([expect.stringMatching(/^Alpha Guard, Dec 1/)])
    unmount()
    render(<WaitingForYou view={data({ ...card, kind: 'repeat_fill', guardId: 'g4', date: null, shift: null })} onStore={vi.fn()} />)
    expect(listed()).toEqual([expect.stringMatching(/^Delta Guard, Dec 2/)])
  })
})

describe('two stores, a guard with no day at the asking store', () => {
  const q: ViewRequest = {
    ...request, id: 'q3', kind: 'two_stores', guardId: 'g1', shift: null, by: 'head_sa', mayAnswer: true, asked: true, claimGone: null,
    other: { id: null, store: 'Sample Store South', hours: null },
  }
  const data = (lines: unknown[]) => ({ ...view(q), names: { g1: 'Alpha Guard' }, usualShift: {}, lines }) as unknown as FullView

  // Catches: "here" is offered and always refused, or "there" is refused because a blank day was sent as shown.
  it.each([
    ['no line', []],
    ['a blank day', [{ guardId: 'g1', days: [{ mark: 'blank', version: null, value: 'blank' }] }]],
  ])('offers only the other store, closing and hold, with %s', async (_name, lines) => {
    render(<WaitingForYou view={data(lines)} onStore={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Worked at this store' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Hours worked')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Not sure yet, hold' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Worked at Sample Store South' }))
    await waitFor(() => expect(vi.mocked(answer).mock.lastCall).toMatchObject(['q3', { answer: 'there', shown: {} }]))
    expect(Object.keys(vi.mocked(answer).mock.lastCall![1].shown!)).toEqual([])
  })

  // Catches: no store has the hours any more, and the only button that would close the question is always refused.
  it('can close the question when the read cannot tell whether a claim is left', async () => {
    render(<WaitingForYou view={data([])} onStore={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Close this question' }))
    await waitFor(() => expect(vi.mocked(answer).mock.lastCall).toMatchObject(['q3', { answer: 'gone' }]))
  })

  // Catches: the second store is offered "here", always refused there, and "this store" is named for hours it does not have.
  it('offers a third store, closing and hold at the store that did not ask', async () => {
    render(<WaitingForYou view={{ ...data([]), requests: [{ ...q, asked: false, claimedHere: false }] }} onStore={vi.fn()} />)
    for (const name of ['Worked at this store', 'Worked at Sample Store South']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    expect(screen.queryByLabelText('Hours worked')).not.toBeInTheDocument()
    expect(screen.getByText("If no third store has this guard's hours, close the question.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close this question' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Not sure yet, hold' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Worked at a third store' }))
    await waitFor(() => expect(vi.mocked(answer).mock.lastCall).toMatchObject(['q3', { answer: 'there' }]))
  })

  // Catches: this store's own hours are gone and a third store has them, yet "here" is offered, always refused, for this guard on its list.
  it('offers no "here" at the second store without its own claim when a third store says worked', () => {
    const lines = [{ guardId: 'g1', days: [{ mark: 'off', kind: 'day_off', version: 1, value: 'off' }] }]
    render(<WaitingForYou view={{ ...data(lines), requests: [{ ...q, asked: false, claimGone: false, claimedHere: false }] }} onStore={vi.fn()} />)
    for (const name of ['Worked at this store', 'Worked at Sample Store South', 'Close this question']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument()
    }
    expect(screen.queryByLabelText('Hours worked')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Worked at a third store' })).toBeInTheDocument()
  })

  it('offers no closing while a claim is known to be left', () => {
    render(<WaitingForYou view={{ ...data([]), requests: [{ ...q, claimGone: false }] }} onStore={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Worked at Sample Store South' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Close this question' })).not.toBeInTheDocument()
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
