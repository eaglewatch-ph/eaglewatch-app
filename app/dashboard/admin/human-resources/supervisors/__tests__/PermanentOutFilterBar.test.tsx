// The Permanent Out filter bar's controls against the URL: an outside change (Back, the tab link) must win, the bar's own echo must not.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import PermanentOutFilterBar from '../PermanentOutFilterBar'

const nav = vi.hoisted(() => ({ writeParams: vi.fn(), query: '' }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.query) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.writeParams }) }))

const [STATUS] = EMPLOYEE_INACTIVE_STATUSES
const BASE = 'view=permanent_out'
const control = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement
const type = (value: string) => fireEvent.change(control('Search'), { target: { value } })
const wait = () => act(() => { vi.advanceTimersByTime(1000) })
/** The query the nth write asked for. */
const written = (n: number) => {
  const sp = new URLSearchParams(nav.query)
  ;(nav.writeParams.mock.calls[n][0] as (sp: URLSearchParams) => void)(sp)
  return sp
}
const mount = (query: string) => {
  nav.query = query
  const view = render(<PermanentOutFilterBar />)
  return (next: string) => { nav.query = next; view.rerender(<PermanentOutFilterBar />) }
}

beforeEach(() => { vi.useFakeTimers(); nav.writeParams.mockClear() })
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
})
