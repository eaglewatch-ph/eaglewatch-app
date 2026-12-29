// The Allowance filter bar's controls against the URL. The navigation a pick starts never lands here, which is the window every
// failure below needs: the page is heavy and takes seconds to redraw.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const h = vi.hoisted(() => ({
  query: '',
  push: vi.fn(),
  replace: vi.fn(),
  bySupervisor: vi.fn(async (_f: unknown) => 'a,b'),
  byClient: vi.fn(async (_f: unknown) => 'a,b'),
  download: vi.fn(),
  toastError: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: h.push, replace: h.replace }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors', // not jsdom's own "/": the URL writer would read window.location
  useSearchParams: () => new URLSearchParams(h.query),
}))
vi.mock('../actions', () => ({ exportBySupervisorCsv: h.bySupervisor, exportByClientCsv: h.byClient }))
vi.mock('@/lib/share-or-download', () => ({ download: h.download }))
vi.mock('sonner', () => ({ toast: { error: h.toastError } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: () => {} }))
// Stands in for the real Link: onNavigate runs on click.
vi.mock('next/link', () => ({
  default: ({ href, onNavigate, scroll: _scroll, children, ...rest }: React.ComponentProps<'a'> & { href: string; scroll?: boolean; onNavigate?: (e: { preventDefault: () => void }) => void }) => (
    <a {...rest} href={href} onClick={(e) => { e.preventDefault(); onNavigate?.({ preventDefault: () => {} }) }}>{children}</a>
  ),
}))
import BySupervisorTable from '../BySupervisorTable'
import FiltersBar from '../FiltersBar'
import AllowanceViewLinks from '../ViewLinks'

const clients = [{ id: 'c1', name: 'Omega Corp' }]
const cities = ['Makati', 'Pasig']
/** `today` is the day the server rendered the page's rows for. */
const bar = (today = '2026-10-14') => <FiltersBar tab="by-supervisor" clients={clients} cities={cities} today={today} />
const mount = (query: string, today?: string) => {
  h.query = query
  const view = render(bar(today))
  /** The URL lands on `next` (a navigation, or Back). */
  return (next: string) => {
    h.query = next
    view.rerender(bar(today))
  }
}
const control = (label: string) => screen.getByLabelText(label) as HTMLInputElement
const pick = (label: string, value: string) => fireEvent.change(control(label), { target: { value } })
const lastPushed = () => Object.fromEntries(new URL(h.push.mock.lastCall![0] as string, 'http://localhost').searchParams)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  for (const fn of [h.push, h.replace, h.bySupervisor, h.byClient, h.download, h.toastError]) fn.mockClear()
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('Allowance FiltersBar', () => {
  // The second pick was written from the last drawn filters: the first was dropped, and the CSV exported the old ones.
  it('two quick picks keep both, and Download CSV exports them', async () => {
    mount('view=allowance')
    pick('Client', 'c1')
    pick('City', 'Pasig')
    expect(lastPushed()).toEqual({ view: 'allowance', client: 'c1', city: 'Pasig' })
    expect(control('Client').value).toBe('c1')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download CSV' })) })
    expect(h.bySupervisor).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'c1', city: 'Pasig' }))
  })

  // A hand-edited URL repeats a key: the page shows the first value, and the CSV exported the last.
  it('a repeated URL parameter exports the first value, as the page shows', async () => {
    mount('view=allowance&asOf=2026-01-01&asOf=2026-02-01&client=c1&client=')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download CSV' })) })
    expect(h.bySupervisor).toHaveBeenCalledWith(expect.objectContaining({ asOf: '2026-01-01', clientId: 'c1' }))
  })

  // Left open past midnight, the box and the CSV moved to the new day while the table still showed the one before.
  it('after midnight the box and CSV keep the page day, and picking the new day writes it', async () => {
    mount('view=allowance', '2026-10-13')
    expect(control('As of').value).toBe('2026-10-13')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download CSV' })) })
    expect(h.bySupervisor).toHaveBeenCalledWith(expect.objectContaining({ asOf: '2026-10-13' }))
    pick('As of', '2026-10-14')
    expect(lastPushed()).toEqual({ view: 'allowance', asOf: '2026-10-14' })
  })

  // Just after midnight the picked day can still look like today here, and a dropped date loaded the server's next day.
  it('picking the page day writes it in the URL', () => {
    mount('view=allowance&asOf=2026-09-01')
    pick('As of', '2026-10-14')
    expect(lastPushed()).toEqual({ view: 'allowance', asOf: '2026-10-14' })
  })

  // Every keystroke in the year was written: years 0002, 0020 and 0202 each started a heavy load and left a Back step.
  it('typing a year writes the date once', () => {
    mount('view=allowance')
    for (const v of ['0002-05-01', '0020-05-01', '0202-05-01', '2025-05-01']) pick('As of', v)
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(lastPushed()).toEqual({ view: 'allowance', asOf: '2025-05-01' })
  })

  // An emptied box wrote an empty date, which jumped the page to today in the middle of typing.
  it('an emptied date box writes nothing and goes back to the URL date on leaving it', () => {
    mount('view=allowance&asOf=2026-09-01')
    pick('As of', '')
    expect(h.push).not.toHaveBeenCalled()
    fireEvent.blur(control('As of'))
    expect(control('As of').value).toBe('2026-09-01')
  })

  // A download that failed showed nothing at all, so it looked as if the button did not work.
  it('a failed download says so, without the error text', async () => {
    h.bySupervisor.mockRejectedValueOnce(new Error('relation secret_table does not exist'))
    mount('view=allowance')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download CSV' })) })
    expect(h.toastError).toHaveBeenCalledWith('Download failed — check your connection and try again.')
    expect(h.download).not.toHaveBeenCalled()
  })

  // Back shows the page the user returned to; a search still waiting would then be written on top of it.
  it('Back drops a search still waiting', async () => {
    vi.useFakeTimers()
    const go = mount('view=allowance&city=Pasig')
    pick('Search', 'ana')
    window.history.replaceState(null, '', '?view=allowance')
    fireEvent.popState(window)
    go('view=allowance')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(h.push).not.toHaveBeenCalled()
    expect(control('Search').value).toBe('')
    expect(control('City').value).toBe('')
    window.history.replaceState(null, '', '/')
  })

  // The bar's own write lands a few seconds late: taking it back from the URL would wipe what was typed since.
  it('its own write landing keeps newer typing', async () => {
    vi.useFakeTimers()
    const go = mount('view=allowance')
    pick('City', 'Pasig')
    pick('Search', 'ana')
    go('view=allowance&city=Pasig')
    expect(control('Search').value).toBe('ana')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(lastPushed()).toEqual({ view: 'allowance', city: 'Pasig', q: 'ana' })
  })

  // The bar followed the clear only once the URL landed: a pick made before that wrote the discarded filters back.
  it('a pick right after Clear filters keeps none of the old filters', () => {
    h.query = 'view=allowance&city=Pasig'
    render(<>{bar()}<BySupervisorTable rows={[]} headcountByDet={{}} tiers={[]} page={1} hasRows headcountDate="2026-10-14" /></>)
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(control('City').value).toBe('')
    pick('Client', 'c1')
    expect(lastPushed()).toEqual({ view: 'allowance', client: 'c1', nonzero: '0' })
  })

  // By client keeps this bar on screen: a search still waiting was written back over the view just chosen.
  it('the By client link drops a search still waiting', async () => {
    vi.useFakeTimers()
    h.query = 'view=allowance'
    render(<><AllowanceViewLinks tab="by-supervisor" />{bar()}</>)
    pick('Search', 'ana')
    fireEvent.click(screen.getByRole('link', { name: 'By client' }))
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(h.push).toHaveBeenCalledTimes(1)
    expect(lastPushed()).toEqual({ view: 'allowance', tab: 'by-client' })
  })
})
