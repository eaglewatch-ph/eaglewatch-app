/**
 * @vitest-environment jsdom
 */
// components/nav/__tests__/SupervisorsPortalHeader.owner-gate.test.tsx
// R6-F2: a page shell the service worker cached for one account must not show that account's
// detachment / supervisor / client lists to another one. The pickers follow the cookie read now.
// R7-F1: while the first read is pending a data-free placeholder of the same shape holds the room
// (no pop-in), and a doubtful read ('covered') hides the pickers instead of unmounting them.
import { useEffect } from 'react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

const search = vi.hoisted(() => ({ current: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(search.current),
}))
const nav = vi.hoisted(() => ({ pathname: '/dashboard/supervisors-portal/dmc', push: vi.fn(), write: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: nav.write }) }))
vi.mock('@/components/supervisors-portal/SupervisorNotificationsBell', () => ({
  SupervisorNotificationsBell: () => <div data-testid="bell" />,
}))
const mounts = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/components/SearchableSelect', () => ({
  default: function Picker({ options, id, onChange, placeholder }: { options: { value: string; label: string }[]; id: string; onChange: (v: string) => void; placeholder?: string }) {
    useEffect(() => {
      mounts.count += 1
    }, [])
    return (
      <ul data-testid="picker" id={id} data-placeholder={placeholder}>
        {options.map((o) => (
          <li key={o.label}><button type="button" onClick={() => onChange(o.value)}>{o.label}</button></li>
        ))}
      </ul>
    )
  },
}))

const session = vi.hoisted(() => ({
  current: { kind: 'user', id: 'u1' } as import('@/lib/offline/local-session').LocalSession,
}))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => session.current }))

import SupervisorsPortalHeader from '../SupervisorsPortalHeader'
import { CONFIRM_DELAY_MS } from '@/lib/offline/use-session-owner'
import { resetSignedOutLatchForTests } from '@/lib/offline/notices'
import { TAP_MD } from '@/lib/ui/tap-target'

const props = {
  detachments: [{ id: 'd1', name: 'Alpha Detachment', status: 'active', clientId: 'c1', clientName: 'Client One' }],
  supervisors: [{ id: 's1', fullName: 'Sam Supervisor', employeeType: 'supervisor', detachmentIds: ['d1'] }],
  clients: [{ id: 'c1', name: 'Client One' }],
  isAdmin: true,
  isSupervisor: false,
  userId: 'u1',
}
const lists = ['Alpha Detachment', 'Sam Supervisor', 'Client One']
const twoSites = [...props.detachments, { id: 'd2', name: 'Bravo Detachment', status: 'active', clientId: 'c2', clientName: 'Client Two' }]
const slot = (container: ParentNode) => container.querySelector('[data-portal-filters]')

beforeEach(() => {
  session.current = { kind: 'user', id: 'u1' }
  mounts.count = 0
  search.current = ''
  nav.pathname = '/dashboard/supervisors-portal/dmc'
  nav.push.mockClear()
  nav.write.mockClear()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  resetSignedOutLatchForTests()
})

describe('SupervisorsPortalHeader owner gate', () => {
  it('shows the pickers and the role line when the cookie names the viewer', () => {
    render(<SupervisorsPortalHeader {...props} />)
    expect(screen.getAllByTestId('picker').length).toBeGreaterThan(0)
    for (const t of lists) expect(screen.getAllByText(t).length).toBeGreaterThan(0)
    expect(screen.getByText('Admin view')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull()
  })

  it('hides the pickers, the placeholder and the role line when the cookie names another user, keeps the rest of the header', () => {
    session.current = { kind: 'user', id: 'u2' }
    const { container } = render(<SupervisorsPortalHeader {...props} />)
    expect(screen.queryAllByTestId('picker')).toHaveLength(0)
    for (const t of lists) expect(screen.queryByText(t)).toBeNull()
    expect(screen.queryByText('Admin view')).toBeNull()
    expect(slot(container)).toBeNull()
    expect(screen.getByText('Supervisors Portal')).toBeTruthy()
    expect(screen.getByTestId('bell')).toBeTruthy()
  })

  it('server HTML carries a data-free placeholder of the same shape, none of the lists', () => {
    const html = renderToString(<SupervisorsPortalHeader {...props} />)
    for (const t of lists) expect(html).not.toContain(t)
    expect(html).not.toContain('Admin view')
    expect(html).toContain('Supervisors Portal')
    expect(html).toContain('data-portal-filters="pending"')
    // Sized from isAdmin / clients: three cells (client, detachment, supervisor); Clear only exists once something is picked.
    expect(html.match(/data-portal-cell/g)).toHaveLength(3)
    expect(html).not.toContain('data-portal-button')
  })

  it('the placeholder of a non-admin supervisor without clients with several sites has only the detachment cell', () => {
    const html = renderToString(
      <SupervisorsPortalHeader {...props} detachments={twoSites} isAdmin={false} isSupervisor clients={[]} supervisors={[]} />,
    )
    expect(html.match(/data-portal-cell/g)).toHaveLength(1)
    expect(html).not.toContain('data-portal-button')
  })

  it('the placeholder fields carry the same TAP_MD floor as the real pickers, and the label keeps the real label line box', () => {
    const html = renderToString(<SupervisorsPortalHeader {...props} />)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const cells = doc.querySelectorAll('[data-portal-cell]')
    expect(cells.length).toBeGreaterThan(0)
    for (const cell of Array.from(cells)) {
      const [label, field] = Array.from(cell.children)
      for (const cls of TAP_MD.split(' ')) expect(field.classList.contains(cls)).toBe(true)
      expect(label.classList.contains('text-xs')).toBe(true)
    }
  })

  // R8-S1: the placeholder is sized from the same values as the real controls, including officer preview.
  describe('placeholder matches the real header layout', () => {
    const officerProps = {
      ...props,
      supervisors: [
        { id: 's1', fullName: 'Sam Supervisor', employeeType: 'supervisor', detachmentIds: ['d1'] },
        { id: 's2', fullName: 'Idle Officer', employeeType: 'supervisor', detachmentIds: [] },
      ],
      clients: [
        { id: 'c1', name: 'Client One' },
        { id: 'c2', name: 'Client Two' },
      ],
    }
    const views = [
      ['no preview (admin)', ''],
      ['preview of an officer with a client', 'view=s1'],
      ['preview of an officer with no client', 'view=s2'],
    ] as const

    for (const [name, query] of views) {
      it(name, () => {
        search.current = query
        const html = renderToString(<SupervisorsPortalHeader {...officerProps} />)
        const { container } = render(<SupervisorsPortalHeader {...officerProps} />)
        const real = slot(container) as HTMLElement
        expect(real.getAttribute('data-portal-filters')).toBe('open')
        const realCells = real.querySelectorAll('[data-portal-field]').length
        // Clear once something is picked, plus the switch when that is a supervisor.
        const realButtons = [...real.querySelectorAll('button, input')].filter((el) => !el.closest('[data-portal-field]')).length
        expect(html.match(/data-portal-cell/g)).toHaveLength(realCells)
        expect(html.match(/data-portal-button/g) ?? []).toHaveLength(realButtons)
      })
    }

    it('officer preview offers the switch, on, and drops the Client cell for an officer with no site', () => {
      search.current = 'view=s2'
      const html = renderToString(<SupervisorsPortalHeader {...officerProps} />)
      expect(html.match(/data-portal-cell/g)).toHaveLength(2)
      expect(html.match(/data-portal-button/g)).toHaveLength(2)
      render(<SupervisorsPortalHeader {...officerProps} />)
      expect(screen.getByRole('switch', { name: 'See it as they do' }).getAttribute('aria-checked')).toBe('true')
    })
  })

  it('covered keeps the picker mounted (one mount, same element) but hidden and inert, then restores it', async () => {
    vi.useFakeTimers()
    const { container } = render(<SupervisorsPortalHeader {...props} />)
    const picker = screen.getAllByTestId('picker')[0]
    const mountedOnce = mounts.count
    expect(slot(container)?.getAttribute('data-portal-filters')).toBe('open')

    session.current = { kind: 'unknown' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    const covered = slot(container) as HTMLElement
    expect(covered.getAttribute('data-portal-filters')).toBe('covered')
    expect(covered.hidden).toBe(true)
    expect(covered.hasAttribute('inert')).toBe(true)
    expect(screen.getAllByTestId('picker')[0]).toBe(picker)

    session.current = { kind: 'user', id: 'u1' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    expect((slot(container) as HTMLElement).hidden).toBe(false)
    expect(screen.getAllByTestId('picker')[0]).toBe(picker)
    expect(mounts.count).toBe(mountedOnce) // never remounted
  })

  it('a second doubtful read closes it: the pickers unmount', async () => {
    vi.useFakeTimers()
    const { container } = render(<SupervisorsPortalHeader {...props} />)
    session.current = { kind: 'unknown' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_DELAY_MS)
    })
    expect(slot(container)).toBeNull()
    expect(screen.queryAllByTestId('picker')).toHaveLength(0)
  })
})

describe('SupervisorsPortalHeader picks', () => {
  const written = () => {
    const sp = new URLSearchParams(search.current)
    ;(nav.write.mock.calls.at(-1)![0] as (p: URLSearchParams) => void)(sp)
    return sp.toString()
  }
  const oneSite = { ...props, isAdmin: false, isSupervisor: true, clients: [], supervisors: [] }

  // Failure caught: a one-site supervisor given dead pickers, or a site name painted before the owner gate opens.
  it('a one-site supervisor gets the site name and no controls, and nothing personal in server HTML', () => {
    const html = renderToString(<SupervisorsPortalHeader {...oneSite} />)
    expect(html).not.toContain('Alpha Detachment')
    expect(html).toContain('data-portal-line="pending"')
    expect(html).not.toContain('data-portal-filters')
    const { container } = render(<SupervisorsPortalHeader {...oneSite} />)
    expect(screen.getByText('Alpha Detachment')).toBeTruthy()
    expect(container.querySelectorAll('button, input, [data-testid="picker"]')).toHaveLength(0)
  })

  // Failure caught: the switch losing the picked site or client, or leaving both sup and view set.
  it('switching between a supervisor filter and seeing it as they do keeps det and client', () => {
    search.current = 'sup=s1&det=d1&client=c1'
    render(<SupervisorsPortalHeader {...props} />)
    fireEvent.click(screen.getByRole('switch'))
    expect(written()).toBe('det=d1&client=c1&view=s1')
    cleanup()
    search.current = 'view=s1&det=d1&client=c1'
    render(<SupervisorsPortalHeader {...props} />)
    // Pressing the words works too: they are the switch's label.
    fireEvent.click(screen.getByText('See it as they do'))
    expect(written()).toBe('det=d1&client=c1&sup=s1')
  })

  // Failure caught: a pick bouncing to the Dashboard, or keeping the old site's page number and several-sites selection.
  it('a pick stays on the tab, keeps its filters and drops dets and row pointers', () => {
    search.current = 'dets=d1&tab=expired&q=abc&page=3&mv_page=2&guard=g1'
    render(<SupervisorsPortalHeader {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Alpha Detachment' }))
    expect(nav.push).not.toHaveBeenCalled()
    expect(written()).toBe('tab=expired&q=abc&det=d1')
  })

  it('a pick on a form under a tab goes to the tab page', () => {
    nav.pathname = '/dashboard/supervisors-portal/daily-reports/augmentation/new'
    render(<SupervisorsPortalHeader {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Alpha Detachment' }))
    expect(nav.push).toHaveBeenCalledWith('/dashboard/supervisors-portal/daily-reports?det=d1')
  })

  // Failure caught: a tab pressed while a pick is still loading leaves the header naming the picked site over the old data.
  it('a pick still pending is dropped when the tab changes and the query does not', () => {
    const view = render(<SupervisorsPortalHeader {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Alpha Detachment' }))
    expect(screen.getByRole('button', { name: 'Clear' })).toBeTruthy()
    nav.pathname = '/dashboard/supervisors-portal/roster'
    view.rerender(<SupervisorsPortalHeader {...props} />)
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull()
  })

  // Failure caught: a one-site supervisor opening an old link for another site or client, refused on every tab with no way out.
  it.each(['det=d9', 'client=c9', 'dets=d8,d9'])('a one-site supervisor on a link for somewhere else (%s) gets Clear and nothing else', (query) => {
    search.current = query
    const html = renderToString(<SupervisorsPortalHeader {...oneSite} />)
    expect(html.match(/data-portal-button/g)).toHaveLength(1)
    expect(html).not.toContain('data-portal-cell')
    const { container } = render(<SupervisorsPortalHeader {...oneSite} />)
    expect(container.querySelectorAll('button, input, [data-testid="picker"]')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(written()).toBe('')
  })

  it('a one-site supervisor on a link for their own site and client stays control-free', () => {
    search.current = 'det=d1&client=c1&dets=d1'
    const { container } = render(<SupervisorsPortalHeader {...oneSite} />)
    expect(container.querySelectorAll('button, input, [data-testid="picker"]')).toHaveLength(0)
  })

  // Failure caught: the header counting a selected site that the picked client removes from the page.
  it('counts only the selected sites the picked client shows', () => {
    search.current = 'dets=d1,d2&client=c1'
    const admin = render(<SupervisorsPortalHeader {...props} detachments={twoSites} />)
    expect(admin.container.querySelector('#portal-detachment')?.getAttribute('data-placeholder')).toBe('1 site selected')
    cleanup()
    const { container } = render(<SupervisorsPortalHeader {...oneSite} detachments={twoSites} />)
    expect(container.querySelector('#portal-detachment')?.textContent).toBe('Alpha Detachment')
  })
})

describe('SupervisorsPortalHeader site picker (a supervisor with several sites)', () => {
  const site = (id: string, name: string) => ({ id, name, status: 'active', clientId: null, clientName: null })
  const several = {
    ...props, isAdmin: false, isSupervisor: true, clients: [], supervisors: [],
    detachments: [site('d1', 'Alpha Detachment'), site('d2', 'Bravo Detachment'), site('d3', 'Charlie Detachment')],
  }
  const written = () => {
    const sp = new URLSearchParams(search.current)
    ;(nav.write.mock.calls.at(-1)![0] as (p: URLSearchParams) => void)(sp)
    return sp
  }
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Detachment' }))
  const tick = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name: `Include ${name} Detachment` }))
  const ticked = () => screen.getAllByRole('checkbox').map((c) => c.getAttribute('aria-checked'))

  // Failure caught: the several-sites pick writing the wrong sites, or ?det= left beside ?dets= (det wins on every page).
  it('ticked sites are written as dets without det; a tapped name is written as det only', () => {
    search.current = 'det=d3'
    render(<SupervisorsPortalHeader {...several} />)
    open()
    expect(screen.getByRole('button', { name: 'Show 1 site' })).toHaveProperty('disabled', true)
    tick('Charlie')
    tick('Alpha')
    tick('Bravo')
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 sites' }))
    expect(written().toString()).toBe('dets=d1%2Cd2')
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByRole('button', { name: 'Detachment' }).textContent).toBe('2 of 3 sites')
    open()
    expect(ticked()).toEqual(['true', 'true', 'false'])
    fireEvent.click(screen.getByRole('button', { name: 'Bravo Detachment' }))
    expect(written().toString()).toBe('det=d2')
  })

  // Failure caught: an "all" pick frozen into the URL misses a site assigned later.
  it('ticking every site clears both det and dets', () => {
    search.current = 'dets=d1,d2'
    render(<SupervisorsPortalHeader {...several} />)
    open()
    tick('Charlie')
    fireEvent.click(screen.getByRole('button', { name: 'Show 3 sites' }))
    expect(written().toString()).toBe('')
    expect(screen.getByRole('button', { name: 'Detachment' }).textContent).toBe('All my sites (3)')
  })

  // Failure caught: ticks left from before a tab change (or Escape) applied later over the pick now on screen.
  it('unapplied ticks do not survive Escape or a URL change', () => {
    const view = render(<SupervisorsPortalHeader {...several} />)
    open()
    tick('Alpha')
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Detachment' }))
    open()
    expect(ticked()).toEqual(['false', 'false', 'false'])
    tick('Alpha')
    search.current = 'det=d2'
    view.rerender(<SupervisorsPortalHeader {...several} />)
    expect(ticked()).toEqual(['false', 'true', 'false'])
  })

  // Failure caught: site names left on a shared phone after another account signs in, e.g. in a menu drawn outside
  // the header.
  it('another user in the session cookie hides the open menu at once, then takes every site name out of the page', async () => {
    vi.useFakeTimers()
    const { container } = render(<SupervisorsPortalHeader {...several} />)
    open()
    const named = () => screen.queryAllByText(/(Alpha|Bravo|Charlie) Detachment/)
    expect(named().length).toBeGreaterThan(0)
    session.current = { kind: 'user', id: 'u2' }
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
    for (const el of named()) expect(el.closest('[data-portal-filters][hidden]')).not.toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_DELAY_MS)
    })
    expect(slot(container)).toBeNull()
    expect(document.body.innerHTML).not.toMatch(/Alpha|Bravo|Charlie/)
  })
})
