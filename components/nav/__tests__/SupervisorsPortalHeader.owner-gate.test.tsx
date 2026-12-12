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
import { cleanup, render, screen } from '@testing-library/react'
import { renderToString } from 'react-dom/server'

const search = vi.hoisted(() => ({ current: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search.current),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/supervisors-portal/SupervisorNotificationsBell', () => ({
  SupervisorNotificationsBell: () => <div data-testid="bell" />,
}))
const mounts = vi.hoisted(() => ({ count: 0 }))
vi.mock('@/components/SearchableSelect', () => ({
  default: function Picker({ options }: { options: { label: string }[] }) {
    useEffect(() => {
      mounts.count += 1
    }, [])
    return (
      <ul data-testid="picker">
        {options.map((o) => (
          <li key={o.label}>{o.label}</li>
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
const slot = (container: ParentNode) => container.querySelector('[data-portal-filters]')

beforeEach(() => {
  session.current = { kind: 'user', id: 'u1' }
  mounts.count = 0
  search.current = ''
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
    expect(screen.getByRole('button', { name: 'Apply' })).toBeTruthy()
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
    // Sized from isAdmin / clients: four cells (client, detachment, supervisor, view-as) plus Apply and Clear.
    expect(html.match(/data-portal-cell/g)).toHaveLength(4)
    expect(html.match(/data-portal-button/g)).toHaveLength(2)
  })

  it('the placeholder of a non-admin supervisor without clients has only the detachment cell and no Clear', () => {
    const html = renderToString(
      <SupervisorsPortalHeader {...props} isAdmin={false} isSupervisor clients={[]} supervisors={[]} />,
    )
    expect(html.match(/data-portal-cell/g)).toHaveLength(1)
    expect(html.match(/data-portal-button/g)).toHaveLength(1)
  })

  it('the placeholder fields carry the same TAP_MD floor as the real pickers, and the label keeps the real label line box', () => {
    const html = renderToString(<SupervisorsPortalHeader {...props} />)
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const cells = doc.querySelectorAll('[data-portal-cell]')
    expect(cells.length).toBeGreaterThan(0)
    for (const cell of Array.from(cells)) {
      const [label, field] = Array.from(cell.children)
      for (const cls of TAP_MD.split(' ')) expect(field.classList.contains(cls)).toBe(true)
      expect(label.classList.contains('text-[11px]')).toBe(true)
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
        const realCells = real.querySelectorAll('label').length
        const realButtons = real.querySelectorAll('button').length
        expect(html.match(/data-portal-cell/g)).toHaveLength(realCells)
        expect(html.match(/data-portal-button/g)).toHaveLength(realButtons)
      })
    }

    it('officer preview really drops the Supervisor cell, the Clear button and an empty Client cell', () => {
      search.current = 'view=s2'
      const html = renderToString(<SupervisorsPortalHeader {...officerProps} />)
      expect(html.match(/data-portal-cell/g)).toHaveLength(2)
      expect(html.match(/data-portal-button/g)).toHaveLength(1)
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
