// The Permanent Out and Promotions filter bars' controls against the URL: an outside change (Back, the tab link) must win, the bar's
// own echo must not.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import PermanentOutFilterBar from '../PermanentOutFilterBar'
import PromotionsFilterBar from '../PromotionsFilterBar'

// Like the real writer: each write builds on the latest one still in flight, else on the URL.
const nav = vi.hoisted(() => {
  const state = { query: '', latest: '', writes: [] as string[], writeParams: vi.fn() }
  state.writeParams.mockImplementation((mutate: (sp: URLSearchParams) => void) => {
    const sp = new URLSearchParams(state.latest)
    mutate(sp)
    state.latest = sp.toString()
    state.writes.push(state.latest)
  })
  return state
})
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.query) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams }) }))

const [STATUS, OTHER] = EMPLOYEE_INACTIVE_STATUSES
const BASE = 'view=permanent_out'
const control = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement
const type = (value: string) => fireEvent.change(control('Search'), { target: { value } })
const wait = () => act(() => { vi.advanceTimersByTime(1000) })
/** The query the nth write asked for. */
const written = (n: number) => new URLSearchParams(nav.writes[n])
const mount = (query: string, Bar = PermanentOutFilterBar) => {
  nav.query = nav.latest = query
  const view = render(<Bar />)
  return (next: string) => { nav.query = nav.latest = next; view.rerender(<Bar />) }
}

beforeEach(() => { vi.useFakeTimers(); nav.writeParams.mockClear(); nav.writes.length = 0 })
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('PermanentOutFilterBar and the URL', () => {
  // Back or the tab link changes the rows and the CSV link; stale controls show filters that are off, and the next change re-applies them.
  it('adopts an outside URL change in all three controls and drops the pending search', () => {
    const go = mount(`${BASE}&q=old&status=${STATUS}&sort=name`)
    type('typed')
    go(BASE)
    wait()
    expect(control('Search').value).toBe('')
    expect(control('Status').value).toBe('')
    expect(control('Sort').value).toBe('')
    expect(nav.writeParams).not.toHaveBeenCalled()
  })

  // Back can move only a dropdown: a search still waiting would then be written on top of the page the user just returned to.
  it('drops the pending search when the outside change leaves the search text alone', () => {
    const go = mount(`${BASE}&status=${STATUS}`)
    type('ana')
    go(`${BASE}&sort=name`)
    wait()
    expect(control('Status').value).toBe('')
    expect(control('Sort').value).toBe('name')
    expect(control('Search').value).toBe('')
    expect(nav.writeParams).not.toHaveBeenCalled()
  })

  // Adopting its own late echo would wipe the letters typed while the page was loading, after a search or a dropdown write.
  it('keeps typed text when its own writes echo back', () => {
    const go = mount(BASE)
    type('an')
    wait()
    const searched = written(0).toString()
    type('ana')
    go(searched)
    expect(control('Search').value).toBe('ana')

    fireEvent.change(control('Status'), { target: { value: STATUS } })
    const picked = written(1).toString()
    type('anab')
    go(picked)
    expect(control('Search').value).toBe('anab')
    wait()
    expect(written(2).get('q')).toBe('anab')
    expect(written(2).get('status')).toBe(STATUS)
  })

  // Back from page 2 changes only the page number: a search still waiting would push the user off the page just restored.
  it('drops the pending search when Back only removes the page number', () => {
    const go = mount(`${BASE}&q=old`)
    go(`${BASE}&q=old&page=2`)
    type('typed')
    go(`${BASE}&q=old`)
    wait()
    expect(control('Search').value).toBe('old')
    expect(nav.writeParams).not.toHaveBeenCalled()
  })

  // A URL the bar wrote once is not its echo for ever: Back to it later is the user moving.
  it('treats Back to a URL it wrote earlier as an outside change', () => {
    const go = mount(BASE)
    fireEvent.change(control('Status'), { target: { value: STATUS } })
    const picked = written(0).toString()
    go(picked)
    go(`${picked}&page=2`)
    type('typed')
    go(picked)
    wait()
    expect(control('Search').value).toBe('')
    expect(nav.writeParams).toHaveBeenCalledTimes(1)
  })

  // The first of two quick picks can land after the second was made: it must not undo the second one.
  it('keeps a newer pick when an older write lands first', () => {
    const go = mount(BASE)
    fireEvent.change(control('Status'), { target: { value: STATUS } })
    fireEvent.change(control('Sort'), { target: { value: 'name' } })
    go(written(0).toString())
    expect(control('Sort').value).toBe('name')
    go(written(1).toString())
    expect(control('Status').value).toBe(STATUS)
    expect(control('Sort').value).toBe('name')
  })

  // A pick undone before either write lands leaves the URL as it was: kept on the list, those writes would pass for echoes later.
  it('follows Back to a filtered URL after a quick pick and undo that never landed', () => {
    const go = mount(BASE)
    const pick = (value: string) => fireEvent.change(control('Status'), { target: { value } })
    pick(STATUS)
    const filtered = written(0).toString()
    go(filtered)
    pick('')
    go(written(1).toString())
    pick(STATUS)
    pick('')
    type('typed')
    go(filtered)
    wait()
    expect(control('Status').value).toBe(STATUS)
    expect(control('Search').value).toBe('')
    expect(nav.writeParams).toHaveBeenCalledTimes(4)
  })

  // The same query written twice in one burst lands as the last one: what was written between them must not stay listed.
  it('follows Back after a burst that ends on a query it also wrote first', () => {
    const go = mount(BASE)
    const pick = (value: string) => fireEvent.change(control('Status'), { target: { value } })
    pick(OTHER)
    const earlier = written(0).toString()
    go(earlier)
    pick('')
    go(written(1).toString())
    pick(STATUS)
    pick(OTHER)
    pick(STATUS)
    go(written(4).toString())
    go(earlier)
    expect(control('Status').value).toBe(OTHER)
  })
})

describe('PromotionsFilterBar and the URL', () => {
  const PROMOTIONS = 'view=promotions'
  const pick = (label: 'From' | 'To', value: string) => fireEvent.change(control(label), { target: { value } })

  // Clear emptied the filter but a date picked by hand stayed in its box: the box showed a filter that was off.
  it('empties hand-picked dates on Clear', () => {
    const go = mount(PROMOTIONS, PromotionsFilterBar)
    pick('From', '2026-01-05')
    go(written(0).toString())
    pick('To', '2026-01-09')
    go(written(1).toString())
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    go(written(2).toString())
    expect(control('From').value).toBe('')
    expect(control('To').value).toBe('')
  })

  // The same after Back or the tab link: the rows and the CSV link are unfiltered, the boxes must say so.
  it('empties hand-picked dates on an outside URL change', () => {
    const go = mount(PROMOTIONS, PromotionsFilterBar)
    pick('From', '2026-01-05')
    go(written(0).toString())
    go(PROMOTIONS)
    expect(control('From').value).toBe('')
  })

  // A year typed digit by digit writes once per digit: an earlier write landing must not put the older year back.
  it('keeps a half-typed year while its own earlier write lands', () => {
    const go = mount(PROMOTIONS, PromotionsFilterBar)
    pick('From', '0002-01-05')
    pick('From', '0020-01-05')
    go(written(0).toString())
    expect(control('From').value).toBe('0020-01-05')
  })
})
