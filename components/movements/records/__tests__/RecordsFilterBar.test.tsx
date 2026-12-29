// Records filter bar: "Filters (N)" on phones, and a Reset that only touches this table's own URL keys.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import RecordsFilterBar, { activeFilterCount } from '../RecordsFilterBar'
import RequestsFilterBar from '@/components/guard-requests/records/RequestsFilterBar'

const PATH = '/dashboard/admin/deployment/guard-movement/records'

// Every URL the page is sent to, in order. The address bar never moves: no page lands in these tests.
const navigations: string[] = []
const navigate = (href: string) => { navigations.push(href) }
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  usePathname: () => PATH,
  useRouter: () => ({ replace: navigate, push: navigate }),
}))
// Stands in for the real Link: onNavigate runs on a plain click, and the link navigates unless that prevents it.
vi.mock('next/link', () => ({
  default: ({ href, onNavigate, scroll: _scroll, children, ...rest }: Omit<React.ComponentProps<'a'>, 'href'> & {
    href: string
    scroll?: boolean
    onNavigate?: (e: { preventDefault: () => void }) => void
  }) => (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        e.preventDefault()
        let prevented = false
        onNavigate?.({ preventDefault: () => { prevented = true } })
        if (!prevented) navigate(href)
      }}
    >
      {children}
    </a>
  ),
}))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => <div data-testid="det-picker" /> }))

const TYPES: [string, string][] = [['assignment_order', 'Assignment Order']]
const STATUSES: [string, string][] = [['pending', 'Pending']]
const EMPTY = { q: '', det: '', type: '', status: '', startDate: '', endDate: '', trainingGap: false }

beforeEach(() => {
  navigations.length = 0
  __resetUrlParamsOptimistic()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('activeFilterCount', () => {
  it('counts each set filter once, and ignores the detachment when the bar hides it', () => {
    const set = { ...EMPTY, q: 'cruz', type: 'assignment_order', trainingGap: true, det: 'd1' }
    expect(activeFilterCount(set, true)).toBe(4)
    // Failure caught: the portal (no detachment dropdown) showing "Filters (4)" for three visible filters.
    expect(activeFilterCount(set, false)).toBe(3)
  })
})

describe('RecordsFilterBar on a phone', () => {
  it('collapses the seven fields behind "Filters (N)" and opens them on tap', () => {
    // Failure caught: filters unreachable (or miscounted) once the grid is hidden below md.
    window.history.replaceState(null, '', `${PATH}?q=cruz&type=assignment_order`)
    render(
      <RecordsFilterBar
        movementTypes={TYPES}
        statusOptions={STATUSES}
        initial={{ ...EMPTY, q: 'cruz', type: 'assignment_order' }}
      />,
    )
    const toggle = screen.getByRole('button', { name: /Filters \(2\)/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const region = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(region).toHaveClass('hidden')

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(region).not.toHaveClass('hidden')
    for (const label of ['Name / guard code', 'Detachment', 'Movement type', 'Status', 'Start date on/after', 'End date on/before', 'Training gap only']) {
      expect(region).toHaveTextContent(label)
    }
  })
})

describe('RecordsFilterBar reset on the portal (prefixed params)', () => {
  it('removes only the mv_ keys and keeps the sibling requests table and the scope', () => {
    // Failure caught: Reset wiping the portal's rq_ requests filter or its detachment scope.
    window.history.replaceState(null, '', `${PATH}?mv_q=cruz&mv_status=pending&mv_sort=guard%3Aasc&rq_status=pending&det=d1`)
    render(
      <RecordsFilterBar
        paramPrefix="mv_"
        showDetachment={false}
        movementTypes={TYPES}
        statusOptions={STATUSES}
        initial={{ ...EMPTY, q: 'cruz', status: 'pending' }}
      />,
    )
    const href = screen.getByRole('link', { name: 'Reset filters' }).getAttribute('href')!
    const params = new URL(href, 'http://localhost').searchParams
    expect([...params.keys()].filter((k) => k.startsWith('mv_'))).toEqual([])
    expect(params.get('rq_status')).toBe('pending')
    expect(params.get('det')).toBe('d1')
  })
})

const BARS = {
  Records: (prefix: string) => (
    <RecordsFilterBar paramPrefix={prefix} showDetachment={false} movementTypes={TYPES} statusOptions={STATUSES} initial={EMPTY} />
  ),
  Requests: (prefix: string) => (
    <RequestsFilterBar paramPrefix={prefix} typeOptions={TYPES} statusOptions={STATUSES} initial={EMPTY} />
  ),
}
const nameBox = (bar: HTMLElement) => within(bar).getByPlaceholderText('e.g. Pelarta or 14010')
const statusSelect = (bar: HTMLElement) => within(bar).getByRole('option', { name: 'All statuses' }).closest('select')!
const reset = (bar: HTMLElement) => fireEvent.click(within(bar).getByRole('link', { name: 'Reset filters' }))
const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })

describe.each(['Records', 'Requests'] as const)('%s bar reset', (which) => {
  it('drops a search still waiting, and empties a pick whose page has not landed', async () => {
    // Failure caught: the waiting write lands ~250 ms after Reset and brings the old filters back.
    vi.useFakeTimers()
    window.history.replaceState(null, '', PATH)
    const { container } = render(BARS[which]('mv_'))
    fireEvent.change(statusSelect(container), { target: { value: 'pending' } })
    fireEvent.change(nameBox(container), { target: { value: 'Pgtap' } })
    await wait(100)
    reset(container)
    await wait(1000)
    expect(navigations).toEqual([`${PATH}?mv_status=pending`, PATH])
    expect(nameBox(container)).toHaveValue('')
    expect(statusSelect(container)).toHaveValue('')
  })

  it('writes nothing more after Reset when the search was already sent and its page has not landed', async () => {
    // Failure caught: emptying the box counts as a new search, whose write ~250 ms later can replace the user's next navigation.
    vi.useFakeTimers()
    window.history.replaceState(null, '', PATH)
    const { container } = render(BARS[which]('mv_'))
    fireEvent.change(nameBox(container), { target: { value: 'Pgtap' } })
    await wait(250)
    expect(navigations).toEqual([`${PATH}?mv_q=Pgtap`])
    reset(container)
    await wait(1000)
    expect(navigations).toEqual([`${PATH}?mv_q=Pgtap`, PATH])
    expect(nameBox(container)).toHaveValue('')
  })
})

describe.each([
  ['Records', 'Requests'],
  ['Requests', 'Records'],
] as const)('%s bar reset beside the %s bar (one URL)', (which, sibling) => {
  it('keeps the search waiting in the other bar, without bringing its own filters back', async () => {
    // Failure caught: the other bar's write is built from the query before the Reset, or Reset throws away what was typed there.
    vi.useFakeTimers()
    window.history.replaceState(null, '', `${PATH}?mv_status=pending&rq_status=pending`)
    const mine = render(BARS[which]('mv_')).container
    const other = render(BARS[sibling]('rq_')).container
    // Each bar's mount effect has filled its status from the URL.
    fireEvent.change(nameBox(mine), { target: { value: 'Cruz' } })
    fireEvent.change(nameBox(other), { target: { value: 'Pgtap' } })
    await wait(100)
    reset(mine)
    await wait(1000)
    const last = new URL(navigations.at(-1)!, 'http://localhost').searchParams
    expect(Object.fromEntries(last)).toEqual({ rq_status: 'pending', rq_q: 'Pgtap' })
    expect(nameBox(other)).toHaveValue('Pgtap')
  })
})
