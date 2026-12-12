import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { MouseEvent, ReactNode } from 'react'

// The backlog digest's "Licences: N expired — see the Licences list" line is a link to the Licences list. DigestBody sits INSIDE the row's
// wrapping <Link>, so the licence link is a SIBLING <Link> after it in the same <li> (an <a> in an <a> is invalid HTML), reusing the row's
// mark-read click. Href has no `det`: a covering supervisor would be denied a detachment they do not own, so each reader sees their own.
const { refresh, markRead } = vi.hoisted(() => ({ refresh: vi.fn(), markRead: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ markNotificationRead: markRead, markNotificationDismissed: vi.fn() }))
vi.mock('next/link', () => ({
  default: ({ href, onClick, children, className }: { href: string; onClick?: (e: MouseEvent) => void; children: ReactNode; className?: string }) => (
    <a href={href} className={className} onClick={(e) => { onClick?.(e); e.preventDefault() }}>{children}</a>
  ),
}))

import { InboxList, type InboxNotification } from '../InboxList'

const LIST_HREF = '/dashboard/supervisors-portal/expiring-files?tab=licences&window=expired&pending=0'
const LINE = 'Licences: 4 expired — see the Licences list'
const guardRows = Array.from({ length: 8 }, (_, i) => `Guard ${i} — NBI — worst ${i + 1} days overdue`)
const digest = (over: Partial<InboxNotification> = {}): InboxNotification => ({
  id: 'n1', kind: 'doc201.expired_backlog_digest', priority: 'low', title: 'Backlog digest',
  body: ['— Under a year (8 guards) —', ...guardRows, LINE, '…and 3 more guards'].join('\n'),
  payload: {}, read_at: null, dismissed_at: null, detachment_id: 'det-1', detachment_name: 'Alpha', topic: null,
  created_at: '2026-10-05T23:00:00Z', ...over,
})
const NOW = Date.parse('2026-10-06T00:00:00Z')
const ui = (items: InboxNotification[]) => <InboxList items={items} nowMs={NOW} />

beforeEach(() => { vi.clearAllMocks(); markRead.mockResolvedValue({ ok: true }) })
afterEach(cleanup)

describe('InboxList — licence count link on the backlog digest', () => {
  it('links the line to the Licences list (no det), visible while the digest is collapsed with 8 guard rows', () => {
    render(ui([digest()]))
    expect(screen.getByText('Show all 8 guards')).toBeTruthy()
    const link = screen.getByRole('link', { name: LINE })
    expect(link.getAttribute('href')).toBe(LIST_HREF)
    expect(link.getAttribute('href')).not.toContain('det=')
  })

  it('renders no <a> inside another <a>, and the licence link is a sibling in the same <li>', () => {
    const { container } = render(ui([digest()]))
    expect(container.querySelectorAll('a a')).toHaveLength(0)
    const link = screen.getByRole('link', { name: LINE })
    const li = link.closest('li')!
    expect(li.querySelectorAll('a')).toHaveLength(2) // the row link (digest destination) + the licence link
    expect(link.parentElement).toBe(li)
    // The line is not also printed inside the row link.
    expect(screen.getAllByText(LINE)).toHaveLength(1)
  })

  it('clicking it marks the notification read (an unread row)', async () => {
    render(ui([digest()]))
    fireEvent.click(screen.getByRole('link', { name: LINE }))
    await waitFor(() => expect(markRead).toHaveBeenCalledWith('n1'))
  })

  it('an already-read row does not call mark-read again', () => {
    render(ui([digest({ read_at: '2026-10-05T23:30:00Z' })]))
    fireEvent.click(screen.getByRole('link', { name: LINE }))
    expect(markRead).not.toHaveBeenCalled()
  })

  it('a digest without a licence line has only the row link', () => {
    const { container } = render(ui([digest({ body: ['— Under a year (1 guard) —', guardRows[0]].join('\n') })]))
    expect(container.querySelectorAll('a')).toHaveLength(1)
    expect(container.querySelector(`a[href="${LIST_HREF}"]`)).toBeNull()
  })
})
