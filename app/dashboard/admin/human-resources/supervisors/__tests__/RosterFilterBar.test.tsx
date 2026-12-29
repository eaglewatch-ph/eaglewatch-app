import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const PATH = '/dashboard/admin/human-resources/supervisors'

// Every URL the page is sent to, by whichever route, in order.
const navigations: string[] = []
const push = vi.fn((href: string) => { navigations.push(href) })
const replace = vi.fn((href: string) => { navigations.push(href) })
// What useSearchParams() shows: it moves only when a test says a page has landed.
let current = new URLSearchParams()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => PATH,
  useSearchParams: () => current,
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
        if (!prevented) push(href)
      }}
    >
      {children}
    </a>
  ),
}))

import RosterFilterBar from '../RosterFilterBar'
import RosterTable from '../RosterTable'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

beforeEach(() => {
  navigations.length = 0
  push.mockClear()
  replace.mockClear()
  __resetUrlParamsOptimistic()
  current = new URLSearchParams('city=Manila&sort=desc&kind=support&page=3')
})
afterEach(() => { cleanup(); vi.useRealTimers() })

const nameBox = () => screen.getByText(/^Search by name/).parentElement!.querySelector('input')!
const statusSelect = () => screen.getByRole('option', { name: 'All statuses' }).closest('select')!
const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms) })

describe('RosterFilterBar', () => {
  it('typing a name keeps the city, sort and role kind already in the URL', async () => {
    // Failure caught: changing one filter rewrote the whole query string, so typing a name silently cleared the chosen city, the sort
    // and the role kind.
    render(<RosterFilterBar detachments={[]} initial={{}} />)
    fireEvent.change(nameBox(), { target: { value: 'Pgtap' } })
    await waitFor(() => expect(replace).toHaveBeenCalled())
    const next = new URL(replace.mock.calls[0][0] as string, 'http://localhost').searchParams
    expect(Object.fromEntries(next)).toEqual({ city: 'Manila', sort: 'desc', kind: 'support', q: 'Pgtap' })
  })
})

describe.each([
  ['link', 'Reset filters'],
  ['button', 'Clear filters'],
] as const)('the roster\'s "%s": %s', (role, name) => {
  function renderPage() {
    render(
      <>
        <RosterFilterBar detachments={[]} initial={{ status: current.get('status') ?? '' }} />
        <RosterTable rows={[]} hasFilters />
      </>,
    )
  }

  it('drops a search still waiting to be written', async () => {
    // Failure caught: the waiting write, built from the query before the click, lands ~250 ms later and brings the old filters back.
    vi.useFakeTimers()
    current = new URLSearchParams('status=on_duty')
    renderPage()
    fireEvent.change(nameBox(), { target: { value: 'Pgtap' } })
    await wait(100)
    fireEvent.click(screen.getByRole(role, { name }))
    await wait(1000)
    expect(navigations).toEqual([PATH])
    expect(nameBox()).toHaveValue('')
  })

  it('empties a search and a pick already sent whose page has not landed', async () => {
    // Failure caught: the URL value goes '' -> '', so nothing re-syncs and the text and the pick stay above an unfiltered list.
    vi.useFakeTimers()
    current = new URLSearchParams()
    renderPage()
    fireEvent.change(statusSelect(), { target: { value: 'on_duty' } })
    fireEvent.change(nameBox(), { target: { value: 'Pgtap' } })
    await wait(250)
    expect(navigations.at(-1)).toBe(`${PATH}?status=on_duty&q=Pgtap`)
    fireEvent.click(screen.getByRole(role, { name }))
    await wait(1000)
    expect(navigations.at(-1)).toBe(PATH)
    expect(nameBox()).toHaveValue('')
    expect(statusSelect()).toHaveValue('')
  })
})
