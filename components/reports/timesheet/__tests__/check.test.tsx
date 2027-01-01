// Checking many stores at once: the press must send every ready store of the SA as it stood when the box opened, and a refusal must be
// named, never counted as checked.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ListStore, StoreSummary } from '@/lib/timesheet/filters'
import TimesheetPage, { type TimesheetPageProps } from '../TimesheetPage'

const actions = vi.hoisted(() => ({ checkStores: vi.fn() }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions', () => ({
  checkStores: actions.checkStores, openAgain: vi.fn(), setCompareStore: vi.fn(), saveDays: vi.fn(), undoBatch: vi.fn(),
  setEmptyPosts: vi.fn(), setNoOrder: vi.fn(), addGuard: vi.fn(), ask: vi.fn(), answer: vi.fn(), takeBack: vi.fn(),
}))
// Nothing is opened here; these server modules must not load.
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/actions', () => ({
  openStore: vi.fn(), openDay: vi.fn(), loadOneDay: vi.fn(),
}))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams('sa=e1&status=ready&q=alpha'),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: vi.fn(), createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))
vi.mock('@/lib/dmc/soundoff-summary-action', () => ({ loadDtrCellSoundoffs: vi.fn(), loadDtrCellDarPost: vi.fn() }))

const D = '2026-12-01'
const store = (id: string, name: string, status: StoreSummary['status'], print: string): ListStore => ({
  id, name, area: null, storeGroup: null, storeGroupLabel: null, type: 'company', compare: false, also: [], coverDates: null,
  summary: {
    status, counts: { missing: 0, decide: 0, silentGuards: 0, handDays: 0, roundedDays: 0, waiting: 0 }, silentIds: [], counted: 0,
    ordered: 0, guards: [], checkedBy: null, checkedAt: null, copiedBy: null, copiedAt: null, print,
  },
})
const page = (stores: ListStore[]) => {
  const props: TimesheetPageProps = {
    half: D, currentHalf: D, openedUnchecked: null, defaultDay: D, seesAll: true, unknownSa: false,
    groups: [{ key: 'e1', kind: 'sa', name: 'Sample Assistant', stores }], saOptions: [{ id: 'e1', name: 'Sample Assistant' }], waiting: [],
  }
  return <TimesheetPage {...props} />
}
const three = (alphaPrint = 'print-a') => [
  store('s1', 'Alpha Store', 'ready', alphaPrint), store('s2', 'Bravo Store', 'ready', 'print-b'),
  store('s3', 'Charlie Store', 'ready', 'print-c'), store('s4', 'Delta Store', 'to_settle', 'print-d'),
]
const answered = (errors: (string | null)[]) => ({
  ok: true, data: { results: errors.map((error, i) => ({ id: `s${i + 1}`, error })) },
})
/** Opens the box and answers with its confirm button. The dialog's code arrives after a loading shell. */
const openBox = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Check 3 ready stores' }))
  return screen.findByRole('button', { name: 'Check 3 stores' }, { timeout: 10_000 })
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('checking the ready stores', { timeout: 20_000 }, () => {
  it('sends every ready store of the SA, not only those the status and search show, as they stood when the box opened', async () => {
    actions.checkStores.mockResolvedValue(answered([null, null, null]))
    const { rerender } = render(page(three()))
    const confirm = await openBox()
    rerender(page(three('print-changed')))
    fireEvent.click(confirm)
    await screen.findByText('3 checked.')
    expect(actions.checkStores).toHaveBeenCalledWith(
      [{ id: 's1', print: 'print-a' }, { id: 's2', print: 'print-b' }, { id: 's3', print: 'print-c' }], D,
    )
  })

  it('names the store that was refused and counts only the others as checked', async () => {
    actions.checkStores.mockResolvedValue(answered([null, 'This store changed while you were looking. It was not checked.', null]))
    render(page(three()))
    fireEvent.click(await openBox())
    expect(await screen.findByText('2 checked, 1 changed while you were looking: Bravo Store.')).toBeInTheDocument()
  })
})
