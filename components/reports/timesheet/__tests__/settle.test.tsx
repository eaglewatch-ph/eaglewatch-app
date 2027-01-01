// Settling and filling: a press that accepts or fills hours must not tick what nobody checked, must not go without saying how the guard is
// known to have worked, and Undo must take back exactly that press.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { storeState } from '@/lib/timesheet/store-state'
import type { DutyIdof, Rec, StoreRead } from '@/lib/timesheet/types'
import { toView, type FullView } from '@/lib/timesheet/view'
import AddGuard from '../AddGuard'
import FillBox from '../FillBox'
import NoOrder from '../NoOrder'
import RoundedList from '../RoundedList'

const actions = vi.hoisted(() => ({ saveDays: vi.fn(), undoBatch: vi.fn(), setNoOrder: vi.fn() }))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ onChange }: { onChange: (e: { id: string }) => void }) => <button onClick={() => onChange({ id: 'g9' })}>Pick Synthetic Guard</button>,
}))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions', () => ({
  saveDays: actions.saveDays, undoBatch: actions.undoBatch, setNoOrder: actions.setNoOrder,
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

const D = '2026-12-01'
const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const ORDER = {
  post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  ...Object.fromEntries(WEEK.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]])),
} as DutyIdof
const record = (date: string, hours: number): Rec => ({
  guard_id: 'g1', work_date: date, status: 'present', hours_rendered: hours, hours_worked: hours, shift: 'DS',
  time_in: `${date}T07:00:00+08:00`, time_out: `${date}T19:30:00+08:00`, source: 'soundoff', edited: false,
})

function view(facts: Partial<StoreRead['facts']> = {}, store: Partial<StoreRead['facts']['store']> = {}): FullView {
  const read: StoreRead = {
    detachment_id: 's1', level: 'sa', can_write: true, stamp: 'stamp-0001', names: { g1: 'Alpha Guard' }, own_guard_ids: [],
    usual_shift: { g1: 'DS' }, offers: [], answers: {},
    facts: {
      detachment_id: 's1', half_start: D, half_end: '2026-12-15',
      store: {
        id: 's1', status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null, ...store,
      },
      idofs: [ORDER], served: [D, '2026-12-02'], roster: [{ guard_id: 'g1', from_date: D, to_date: '2026-12-02', via: 'assigned' }],
      records: [], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [], ...facts,
    },
  }
  return toView(read, storeState(read, '2026-12-20T00:00:00+08:00')) as FullView
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('the rounded days', () => {
  it('starts a day whose relief had not arrived unticked, so one press does not accept it', () => {
    const data = view({
      records: [record(D, 12.5), record('2026-12-02', 12.5)],
      relief: [{ guard_id: 'g1', work_date: '2026-12-02', arrived: false, reason: null }],
    })
    render(<RoundedList view={data} onStore={vi.fn()} />)
    expect(screen.getByRole('checkbox', { name: /Dec 1/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Dec 2/ })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Accept the ordered hours for 1 day' })).toBeEnabled()
  })

  // Catches: a Keep button the server always refuses, because the typed hours are not a half-hour step.
  it('offers Keep only for hours the server can take', () => {
    render(<RoundedList view={view({ records: [record(D, 12.4), record('2026-12-02', 12.5)] })} onStore={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Keep 12.4' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Keep 12.5' })).toBeInTheDocument()
  })
})

describe('filling a short shift', () => {
  const choose = () => fireEvent.change(screen.getByRole('combobox', { name: 'Guard' }), { target: { value: 'g1' } })
  const silent = (sounded_now: boolean) => [{ guard_id: 'g1', before: [false, false] as [boolean, boolean], sounded_now }]

  it('does not fill until How do you know is answered', () => {
    render(<FillBox view={view({ silent: silent(false) })} onStore={vi.fn()} />)
    choose()
    const fill = screen.getByRole('button', { name: /^Fill 2 days/ })
    expect(fill).toBeDisabled()
    fireEvent.change(screen.getByRole('combobox', { name: 'How do you know this guard worked?' }), { target: { value: 'visited' } })
    expect(fill).toBeEnabled()
  })

  it('ticks the dates beforehand only for a guard with no sound-off of their own', () => {
    const { unmount } = render(<FillBox view={view({ silent: silent(true) })} onStore={vi.fn()} />)
    choose()
    expect(screen.getByRole('checkbox', { name: /Dec 1/ })).not.toBeChecked()
    unmount()
    render(<FillBox view={view({ silent: silent(false) })} onStore={vi.fn()} />)
    choose()
    expect(screen.getByRole('checkbox', { name: /Dec 1/ })).toBeChecked()
  })

  it('undoes the press just made, by its own batch id', async () => {
    actions.saveDays.mockImplementation(async (_s: string, _h: string, batch: string) => ({
      ok: true, data: { saved: 2, waiting: 0, batch, store: null },
    }))
    actions.undoBatch.mockResolvedValue({ ok: true, data: { undone: 2, store: null } })
    render(<FillBox view={view({ silent: silent(false) })} onStore={vi.fn()} />)
    choose()
    fireEvent.change(screen.getByRole('combobox', { name: 'How do you know this guard worked?' }), { target: { value: 'visited' } })
    fireEvent.click(screen.getByRole('button', { name: /^Fill 2 days/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await screen.findByText('Undone.')
    expect(actions.undoBatch).toHaveBeenCalledWith('s1', D, actions.saveDays.mock.calls[0][2])
  })
})

describe('add guard', () => {
  // Catches: the box reopens blank and "Add to this store" still adds the guard picked before it was closed.
  it('forgets the picked guard when the box closes', () => {
    render(<AddGuard view={view()} onStore={vi.fn()} />)
    const toggle = () => fireEvent.click(screen.getByRole('button', { name: 'Add guard' }))
    toggle()
    fireEvent.click(screen.getByRole('button', { name: 'Pick Synthetic Guard' }))
    expect(screen.getByRole('button', { name: 'Add to this store' })).toBeEnabled()
    toggle()
    toggle()
    expect(screen.getByRole('button', { name: 'Add to this store' })).toBeDisabled()
  })
})

describe('a store with no order', () => {
  // Catches: saving the night length wipes the day length the store was already given this half month.
  it('sends the saved length of the shift it does not ask about', () => {
    actions.setNoOrder.mockResolvedValue({ ok: true, data: { store: null } })
    const period = { status: 'open' as const, checked_by: null, checked_at: null, no_order: { ds: '12.00', ns: null } }
    render(<NoOrder view={view({ idofs: [], period }, { ds_count: 1, ns_count: 1 })} onStore={vi.fn()} />)
    expect(screen.queryByRole('spinbutton', { name: 'Day shift: hours per guard' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Night shift: hours per guard' }), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save the shift lengths' }))
    expect(actions.setNoOrder).toHaveBeenCalledWith('s1', D, expect.objectContaining({ ds: 12, ns: 10 }))
  })
})
