// An opened store and an opened day: a gap must read as a gap, a store that did not load must not read as an empty one, and the sound-off
// card must not let anybody change a sound-off from this page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { storeState } from '@/lib/timesheet/store-state'
import type { DutyIdof, Rec, SavedDay, StoreRead } from '@/lib/timesheet/types'
import { toView } from '@/lib/timesheet/view'
import { parseFilters, type ListStore } from '@/lib/timesheet/filters'
import OneDayView from '../OneDayView'
import StoreList from '../StoreList'
import TimesheetFilters from '../TimesheetFilters'

const actions = vi.hoisted(() => ({
  openStore: vi.fn(), openDay: vi.fn(), loadOneDay: vi.fn(), loadDtrCellSoundoffs: vi.fn(), saveDays: vi.fn(),
}))

vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions', () => ({
  openStore: actions.openStore, openDay: actions.openDay, loadOneDay: actions.loadOneDay,
}))
// The write actions and the picker are not under test here; their server modules must not load.
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions', () => ({
  saveDays: actions.saveDays, undoBatch: vi.fn(), setEmptyPosts: vi.fn(), setNoOrder: vi.fn(), addGuard: vi.fn(), ask: vi.fn(), answer: vi.fn(),
  takeBack: vi.fn(),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/' }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))
vi.mock('@/lib/dmc/soundoff-summary-action', () => ({ loadDtrCellSoundoffs: actions.loadDtrCellSoundoffs, loadDtrCellDarPost: vi.fn() }))

const D = '2026-12-01'
const WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
const ORDER = {
  post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  ...Object.fromEntries(WEEK.flatMap((d) => [[`${d}_ds_count`, 1], [`${d}_ns_count`, 0]])),
} as DutyIdof

const record: Rec = {
  guard_id: 'g1', work_date: D, status: 'present', hours_rendered: 12, hours_worked: 12, shift: 'DS',
  time_in: `${D}T07:00:00+08:00`, time_out: `${D}T19:00:00+08:00`, source: 'soundoff', edited: false,
}

/** One guard on the list for Dec 1 and 2: 12 hours on the 1st, nothing on the 2nd. */
function view(facts: Partial<StoreRead['facts']> = {}, over: Partial<StoreRead> = {}) {
  const read: StoreRead = {
    detachment_id: 's1', level: 'sa', can_write: true, stamp: 'stamp-0001', names: { g1: 'Alpha Guard' }, own_guard_ids: [],
    usual_shift: { g1: 'DS' }, offers: [], answers: {}, ...over,
    facts: {
      detachment_id: 's1', half_start: D, half_end: '2026-12-15',
      store: {
        id: 's1', status: 'operational', start_date: null, ds_count: null, ns_count: null, duty_ds_start: null, duty_ds_end: null,
        duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: '07:00', client_id: 'c1', dar_owns_hours_from: null,
      },
      idofs: [ORDER], served: [D, '2026-12-02'], roster: [{ guard_id: 'g1', from_date: D, to_date: '2026-12-02', via: 'assigned' }],
      records: [record], elsewhere: [], relief: [], days: [], empty_posts: [], requests: [], period: null, silent: [], ...facts,
    },
  }
  return toView(read, storeState(read, '2026-12-20T00:00:00+08:00'))
}

const store = {
  id: 's1', name: 'Sample Store North', area: 'NCR', storeGroup: null, storeGroupLabel: null, type: 'company' as const, compare: false,
  also: [], coverDates: null, summary: null,
}
const open = () => render(<StoreList stores={[store]} half={D} openId="s1" onOpen={vi.fn()} />)

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('an opened store', () => {
  it('shows ? for a day with nothing on record, and leaves it out of the total', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    open()
    const row = await screen.findByRole('row', { name: /Alpha Guard/ })
    expect(within(row).getByRole('button', { name: /Dec 2: Nothing on record/ })).toHaveTextContent(/^\?$/)
    expect(within(row).getByRole('button', { name: /Dec 1: 12 hours/ })).toHaveTextContent('12')
    expect(within(row).getAllByRole('gridcell').at(-1)).toHaveTextContent(/^12$/)
  })

  it('shows Retry and no ? when the store did not load', async () => {
    actions.openStore.mockResolvedValue({ error: 'The store did not load. Try again.' })
    open()
    expect(await screen.findByRole('alert')).toHaveTextContent('The store did not load. Try again.')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText('?')).not.toBeInTheDocument()
    expect(screen.queryByRole('grid')).not.toBeInTheDocument()
  })

  it('still shows the shifts and what is open when no guard is on the store', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view({ roster: [], records: [] }) })
    open()
    expect(await screen.findByRole('heading', { name: /To settle/ })).toBeInTheDocument()
    expect(screen.getByText('No guard on this store in this half month.')).toBeInTheDocument()
    expect(screen.getByRole('row', { name: /Day hours/ })).toHaveTextContent('12 short')
    expect(screen.getByRole('grid')).toHaveAttribute('tabindex', '0')
  })

  it('says head office answers hours above the order, not the head SA', async () => {
    const asked = {
      id: 'q1', detachment_id: 's1', half_start: D, kind: 'over_order' as const, guard_id: null, work_date: D, shift: 'DS' as const,
      other_detachment_id: null, status: 'open' as const, with_days: false, reason: null, note: null, asked_by: 'u1',
      asked_at: `${D}T20:00:00+08:00`, answer: null, answered_by: null, answered_at: null, guards: null, hours: null,
    }
    const data = view({ requests: [asked] }, { answers: { q1: { may: false, by: 'office', take_back: false } } })
    actions.openStore.mockResolvedValue({ ok: true, data })
    open()
    const row = await screen.findByRole('row', { name: /Day hours/ })
    expect(row).toHaveTextContent('waiting: head office answers')
    expect(row).not.toHaveTextContent('head SA')
  })
})

describe('an opened day', () => {
  it('has no Edit, Delete or Create button on the sound-off, also for the user who submitted it', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    actions.openDay.mockResolvedValue({
      ok: true,
      data: {
        soundoffIds: { start: 'so-start', end: null, dayOff: null },
        detail: { record: null, orders: [], relief: null, set: null, elsewhere: [] },
        history: [],
        day: { mark: 'count', hours: 12, shift: 'DS', by: 'record' }, requests: [], unclear: false,
      },
    })
    actions.loadDtrCellSoundoffs.mockResolvedValue({
      ok: true,
      data: {
        summaries: {
          'so-start': {
            id: 'so-start', type: 'start', shift: 'DS', hoursRendered: null, photoUrl: null, photoSource: null, latitude: null,
            longitude: null, submittedAt: `${D}T07:00:00+08:00`, updatedAt: null, submittedById: 'viewer-user',
            submittedByName: 'Viewer Person', lastEditedById: null, lastEditedByName: null, editReasonCode: null,
            editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
          },
        },
      },
    })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /Dec 1: 12 hours/ }))
    fireEvent.click(await screen.findByRole('button', { name: /photo and place/ }))

    await screen.findByText('Viewer Person')
    const forbidden = () => screen.queryByRole('button', { name: /edit|delete|create/i })
    expect(forbidden()).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    expect(screen.getByText(/not yet submitted/)).toBeInTheDocument()
    expect(forbidden()).not.toBeInTheDocument()
  })

  // Failure caught: the closing panel takes the focus back to its own cell, which closes the day just opened: two presses per day.
  it('opens the next day in one press while another day is open', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    actions.openDay.mockResolvedValue({ error: 'not under test' })
    open()
    const row = await screen.findByRole('row', { name: /Alpha Guard/ })
    fireEvent.click(within(row).getByRole('button', { name: /Dec 1:/ }))
    await screen.findByRole('dialog', { name: /Dec 1$/ })
    fireEvent.click(within(row).getByRole('button', { name: /Dec 2:/ }))
    await screen.findByRole('dialog', { name: /Dec 2$/ })
    // The focus is given back in a timer of the closing panel.
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByRole('dialog', { name: /Dec 2$/ })).toBeTruthy()
  })

  it('shows the day as read when it was opened, not as the store was loaded', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    actions.openDay.mockResolvedValue({
      ok: true,
      data: {
        soundoffIds: { start: null, end: null, dayOff: null },
        detail: { record: null, orders: [], relief: null, set: null, elsewhere: [] },
        history: [],
        day: { mark: 'count', hours: 12, shift: 'DS', by: 'record' }, requests: [], unclear: false,
      },
    })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /Dec 2: Nothing on record/ }))
    const panel = await screen.findByRole('dialog')
    expect(await within(panel).findByText('12 hours.')).toBeInTheDocument()
    expect(within(panel).queryByText(/Nothing on record/)).not.toBeInTheDocument()
  })

  // Failure caught: until the day is read again, the panel says the old hours beside "Saved 11 hours." and its form can be pressed again.
  it('shows the saved hours at once, before the day is read again', async () => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    actions.openDay.mockResolvedValueOnce({
      ok: true,
      data: {
        soundoffIds: { start: null, end: null, dayOff: null },
        detail: { record: null, orders: [], relief: null, set: null, elsewhere: [] },
        history: [],
        day: { mark: 'count', hours: 12, shift: 'DS', by: 'record', version: null, value: 'v12' }, requests: [], unclear: false,
      },
    })
    actions.openDay.mockReturnValue(new Promise(() => {}))
    const saved: SavedDay = {
      guard_id: 'g1', work_date: D, kind: 'worked', shift: 'DS', hours: 11, how: 'changed', reason: 'left_early', known_by: null, note: null,
      needs: [], version: 1, saved_by: 'u1', saved_at: `${D}T20:00:00+08:00`, seen_record: record, seen_elsewhere: [], moved: false,
      elsewhere_changed: false,
    }
    actions.saveDays.mockResolvedValue({ ok: true, data: { saved: 1, waiting: 0, batch: 'b1', store: view({ days: [saved] }) } })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /Dec 1: 12 hours/ }))
    const panel = await screen.findByRole('dialog')
    fireEvent.change(await within(panel).findByRole('spinbutton', { name: 'Other hours' }), { target: { value: '11' } })
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Reason' }), { target: { value: 'left_early' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Save hours' }))
    await within(panel).findByText('Saved 11 hours.')
    expect(actions.openDay).toHaveBeenCalledTimes(2)
    expect(within(panel).getByText(/^11 hours/)).toBeInTheDocument()
    expect(within(panel).queryByText('12 hours.')).not.toBeInTheDocument()
    expect(within(panel).getByRole('spinbutton', { name: 'Other hours' })).toHaveValue(null)
  })

  // Failure caught: a record that only lost its End is called gone, so the SA keeps the hours without looking for the End.
  it.each([
    ['its End is missing', { record: { hours: 10, status: 'present', clock: null, start: `${D}T07:00:00+08:00`, end: null } }, "The guard's record is not complete now, you saved 12 hours."],
    ['it is gone', { record: null }, "The guard's record is gone, you saved 12 hours."],
  ] as const)('says what happened to the record of a Look again day: %s', async (_, detail, words) => {
    actions.openStore.mockResolvedValue({ ok: true, data: view() })
    actions.openDay.mockResolvedValue({
      ok: true,
      data: {
        soundoffIds: { start: null, end: null, dayOff: null },
        detail: { orders: [], relief: null, set: null, elsewhere: [], ...detail },
        history: [],
        day: { mark: 'look_again', saved: { kind: 'worked', shift: 'DS', hours: 12 }, now: null, elsewhereChanged: false, version: 1, value: 'v' },
        requests: [], unclear: false,
      },
    })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /Dec 1: 12 hours/ }))
    expect(await within(await screen.findByRole('dialog')).findByText(words)).toBeInTheDocument()
  })

  // Failure caught: the head SA is told to send a day to the head SA.
  it.each([['sa', 1], ['head_sa', 0], ['office', 0]] as const)('offers "Send to the head SA" to %s: %i', async (level, count) => {
    actions.openStore.mockResolvedValue({ ok: true, data: view({}, { level }) })
    actions.openDay.mockResolvedValue({
      ok: true,
      data: {
        soundoffIds: { start: null, end: null, dayOff: null },
        detail: { record: null, orders: [], relief: null, set: null, elsewhere: [] },
        history: [], day: { mark: 'missing', version: null, value: '', unbacked: true }, requests: [], unclear: false,
      },
    })
    open()
    fireEvent.click(await screen.findByRole('button', { name: /Dec 2: Nothing on record/ }))
    const panel = await screen.findByRole('dialog')
    await within(panel).findByRole('combobox', { name: 'How do you know this guard worked?' })
    expect(within(panel).queryAllByRole('button', { name: 'Send to the head SA' })).toHaveLength(count)
  })
})

describe('an opened day: what it offers', () => {
  const reply = (day: unknown, elsewhere: unknown[] = []) => ({
    ok: true,
    data: {
      soundoffIds: { start: null, end: null, dayOff: null },
      detail: { record: null, orders: [], relief: null, set: null, elsewhere },
      history: [], day, requests: [], unclear: false,
    },
  })
  const openCell = async (cell: RegExp) => {
    open()
    const row = await screen.findByRole('row', { name: /Alpha Guard/ })
    fireEvent.click(within(row).getByRole('button', { name: cell }))
    return screen.findByRole('dialog')
  }

  // Failure caught: a saved day off is turned into paid hours with nothing behind them and no word of how anybody knows.
  it('asks how the guard is known to have worked before a saved day off becomes hours', async () => {
    const off: SavedDay = {
      guard_id: 'g1', work_date: '2026-12-02', kind: 'day_off', shift: null, hours: null, how: 'filled', reason: null, known_by: null, note: null,
      needs: [], version: 1, saved_by: 'u1', saved_at: `${D}T20:00:00+08:00`, seen_record: null, seen_elsewhere: [], moved: false,
      elsewhere_changed: false,
    }
    const data = view({ days: [off] })
    actions.openStore.mockResolvedValue({ ok: true, data })
    actions.openDay.mockResolvedValue(reply(data.lines[0].days[1]))
    const panel = await openCell(/Dec 2:/)
    const twelve = await within(panel).findByRole('button', { name: '12 hours' })
    expect(twelve).toBeDisabled()
    fireEvent.change(within(panel).getByRole('combobox', { name: 'How do you know this guard worked?' }), { target: { value: 'visited' } })
    expect(twelve).toBeEnabled()
  })

  // Failure caught: another store claims a saved day and the page offers a Keep that is always refused and no way to ask where the guard worked.
  it.each([
    ['another store claims saved hours', 'worked', true, 'open', 0, 1],
    ['the claim is gone', 'worked', false, 'open', 1, 0],
    ['another store claims a saved day off', 'day_off', true, 'open', 1, 1],
    ['the store is checked', 'worked', true, 'checked', 0, 0],
  ] as const)('when %s', async (_name, kind, claimed, status, keeps, asks) => {
    const period = { status, checked_by: 'u1', checked_at: `${D}T20:00:00+08:00` }
    actions.openStore.mockResolvedValue({ ok: true, data: view({ period }) })
    const saved = { kind, shift: kind === 'worked' ? 'DS' : null, hours: kind === 'worked' ? 12 : null }
    actions.openDay.mockResolvedValue(reply(
      { mark: 'look_again', saved, now: null, elsewhereChanged: true, version: 1, value: 'v' },
      claimed ? [{ kind: 'worked', store: null }] : [],
    ))
    const panel = await openCell(/Dec 1:/)
    await within(panel).findByText(/changed since you saved this day/)
    expect(within(panel).queryAllByRole('button', { name: 'Keep' })).toHaveLength(keeps)
    expect(within(panel).queryAllByRole('button', { name: 'This guard worked here' })).toHaveLength(asks)
    expect(within(panel).queryAllByText('This store is checked. Open it again to change it.')).toHaveLength(status === 'checked' ? 1 : 0)
    // A note box with no button to send it takes words that are then lost.
    expect(within(panel).queryAllByRole('textbox', { name: /^Note/ })).toHaveLength(status === 'checked' ? 0 : 1)
  })

  // Failure caught: a shift short of its man-hours asks for a reason, and no day of it has one to pick without typing wrong hours first.
  it('has a reason to give on a day of a shift that is short of its hours, and sends it', async () => {
    const ten = (guard_id: string): Rec => ({ ...record, guard_id, hours_rendered: 10, hours_worked: 10, time_out: `${D}T17:00:00+08:00` })
    const data = view(
      {
        idofs: [ORDER, { ...ORDER, hours_per_day: 10 }], records: [ten('g1'), ten('g2')],
        roster: ['g1', 'g2'].map((guard_id) => ({ guard_id, from_date: D, to_date: D, via: 'assigned' as const })),
      },
      { names: { g1: 'Alpha Guard', g2: 'Bravo Guard' } },
    )
    actions.openStore.mockResolvedValue({ ok: true, data })
    actions.openDay.mockResolvedValue(reply(data.lines[0].days[0]))
    actions.saveDays.mockReturnValue(new Promise(() => {}))
    const panel = await openCell(/Dec 1:/)
    fireEvent.change(await within(panel).findByRole('combobox', { name: 'Reason' }), { target: { value: 'left_early' } })
    fireEvent.click(within(panel).getByRole('button', { name: '10 hours' }))
    expect(actions.saveDays.mock.lastCall?.[3]).toMatchObject([{ guardId: 'g1', choice: 'ordered', hours: 10, reason: 'left_early' }])
  })
})

describe('the list filters', () => {
  const summary: ListStore['summary'] = {
    status: 'ready', counts: { missing: 0, decide: 0, silentGuards: 0, handDays: 0, roundedDays: 0, waiting: 0 },
    silentIds: [], counted: 1, ordered: 1,
    guards: ['Alpha Guard'], checkedBy: null, checkedAt: null, copiedBy: null, copiedAt: null, print: 'print-0001',
  }
  const filters = (stores: ListStore[]) => (
    <TimesheetFilters
      filters={parseFilters({}, { seesAll: false })} seesAll={false} saOptions={[]} stores={stores} shown={stores.length}
      onShow={vi.fn()} onGo={vi.fn()}
    />
  )

  it('shows no empty counts to a viewer who only covers stores', () => {
    const { rerender } = render(filters([store]))
    const counts = () => [
      screen.queryByRole('group', { name: 'Status' }),
      screen.queryByText(/with nothing on record/),
      screen.queryByRole('button', { name: 'Has days set by hand' }),
    ]
    for (const el of counts()) expect(el).not.toBeInTheDocument()
    expect(screen.getByText('1 store shown.')).toBeInTheDocument()

    rerender(filters([store, { ...store, id: 's2', summary }]))
    for (const el of counts()) expect(el).toBeInTheDocument()
  })
})

describe('One day', () => {
  const south = { ...store, id: 's2', name: 'Sample Store South' }
  const onDay = (stores: ListStore[]) => <OneDayView half={D} date={D} stores={stores} onDate={vi.fn()} />
  const heading = (name: string) => screen.queryByRole('heading', { name })

  it('reads only the stores not read yet, and nothing when the filters narrow', async () => {
    actions.loadOneDay.mockImplementation(async (_half: string, date: string, ids: string[]) => ({
      ok: true,
      data: ids.map((id) => ({ id, level: 'sa', date, lines: [], names: {}, shifts: [], items: [], requests: [] })),
    }))
    const { rerender } = render(onDay([store]))
    await screen.findByRole('heading', { name: 'Sample Store North' })

    rerender(onDay([store, south]))
    await screen.findByRole('heading', { name: 'Sample Store South' })
    rerender(onDay([south]))
    expect(heading('Sample Store North')).not.toBeInTheDocument()
    rerender(onDay([store, south]))
    expect(heading('Sample Store North')).toBeInTheDocument()

    expect(actions.loadOneDay.mock.calls.map((call) => call[2])).toEqual([['s1'], ['s2']])
  })
})
