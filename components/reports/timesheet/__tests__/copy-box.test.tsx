// The copy box: a store may be marked copied only when what was pasted is what the store says, and never when nothing reached the
// clipboard.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { FullView } from '@/lib/timesheet/view'
import CopyBox from '../CopyBox'

const actions = vi.hoisted(() => ({ openCopy: vi.fn(), takeCopy: vi.fn(), markCopied: vi.fn() }))
vi.mock('@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions', () => actions)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

const view = { id: 's1', halfStart: '2026-12-01', canWrite: true, status: 'checked', compare: false, copied: null } as FullView
const NOT_MARKED = 'This store changed since you opened this box. It was not marked as copied.'

/** The server's store print: a day that changes, then checked again, changes it. */
let store = 'store-1'
let held = ''
const writeText = vi.fn(async (text: string) => { held = text })

beforeEach(() => {
  vi.clearAllMocks()
  store = 'store-1'
  held = 'before'
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  actions.openCopy.mockImplementation(async () => ({
    ok: true,
    data: {
      dates: ['2026-12-01', '2026-12-02'],
      lines: [{ guardId: 'g1', name: 'Alpha Guard', print: 'line-1' }, { guardId: 'g2', name: 'Bravo Guard', print: 'line-2' }],
      print: store,
    },
  }))
  actions.takeCopy.mockImplementation(async (_id: string, _half: string, guardId: string | null) => ({
    ok: true, data: { text: guardId ?? 'all' },
  }))
  actions.markCopied.mockImplementation(async (_id: string, _half: string, print: string) =>
    print === store ? { ok: true, data: { store: view } } : { error: NOT_MARKED })
})
afterEach(cleanup)

const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
async function openBox() {
  press('Copy')
  await screen.findByRole('status')
}

describe('copying line by line', () => {
  it('does not mark a store that changed between two lines', async () => {
    const { rerender } = render(<CopyBox view={view} onStore={vi.fn()} />)
    await openBox()
    press('Copy the line of Alpha Guard')
    await screen.findByText('1 of 2 lines copied')
    expect(screen.queryByRole('button', { name: 'Mark this store as copied' })).toBeNull()

    store = 'store-2'
    rerender(<CopyBox view={{ ...view }} onStore={vi.fn()} />)
    press('Copy the line of Bravo Guard')
    await screen.findByText('2 of 2 lines copied')
    press('Mark this store as copied')

    expect(await screen.findByText(NOT_MARKED)).toBeInTheDocument()
    expect(actions.markCopied).toHaveBeenCalledWith('s1', '2026-12-01', 'store-1')
    expect(screen.queryByText(/^Copied Dec/)).toBeNull()
  })

  it('starts a box that is opened again at no lines copied', async () => {
    render(<CopyBox view={view} onStore={vi.fn()} />)
    await openBox()
    press('Copy the line of Alpha Guard')
    await screen.findByText('1 of 2 lines copied')
    press('Close')
    await openBox()
    expect(screen.getByText('0 of 2 lines copied')).toBeInTheDocument()
  })
})

describe('copying the whole store', () => {
  it.each([
    ['the server says no', () => actions.takeCopy.mockResolvedValueOnce({ error: 'Nothing was copied.' })],
    ['the answer is lost', () => actions.takeCopy.mockRejectedValueOnce(new Error('no connection'))],
    ['the clipboard says no', () => writeText.mockRejectedValueOnce(new Error('not allowed'))],
  ])('marks nothing when %s', async (_name, arrange) => {
    arrange()
    render(<CopyBox view={view} onStore={vi.fn()} />)
    await openBox()
    press('Copy the whole store')
    expect(await screen.findByRole('alert')).toHaveTextContent(/Nothing was copied/)
    expect(held).toBe('before')
    expect(actions.markCopied).not.toHaveBeenCalled()
  })
})
