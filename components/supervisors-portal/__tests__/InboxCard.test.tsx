import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cloneElement } from 'react'
import { render } from '@testing-library/react'

// The home Inbox card's number follows the portal's shared unread count once it
// has loaded (server count until then, or outside the provider), so it never
// shows a different number than the bell — and its dim-at-zero look follows
// the SAME number. Fable P3 (#1321): moving the number into a heroSlot lost the
// dim. Codex + Fable P3 (#1321 final pass): dimming on the frozen server count
// while the number was live showed a grey 0 in a bright card after "Mark all
// read", and an amber 1 in a dimmed card when a notification arrived. Other
// heroSlot cards, which don't pass `empty`, stay as they were.

const mocks = vi.hoisted(() => ({ serverUnread: 0, live: null as number | null }))
vi.mock('@/lib/dashboard/role-home/fetchers/inbox', () => ({
  getInboxForViewer: async () => ({ unread: mocks.serverUnread, latest: [] }),
}))
vi.mock('@/components/notifications/UnreadNotificationsProvider', () => ({
  useUnreadNotifications: () => ({ unread: mocks.live, refresh: vi.fn(), begin: vi.fn() }),
}))

import InboxCard from '../cards/InboxCard'
import { CardShell } from '@/components/dashboard/CardShell'
import type { RoleHomeContext } from '@/lib/dashboard/role-home/types'

const ctx = { viewerUserId: 'viewer-1' } as RoleHomeContext
const card = (c: HTMLElement) => c.querySelector('[data-card-key]') as HTMLElement
const dimmed = (c: HTMLElement) => card(c).className.includes('bg-gray-50')
const hero = (c: HTMLElement, n: number) =>
  Array.from(card(c).querySelectorAll('div.tabular-nums')).find((el) => el.textContent === String(n)) as HTMLElement | undefined

beforeEach(() => {
  mocks.serverUnread = 0
  mocks.live = null
})

describe('Inbox card', () => {
  it('shows the server count, dimmed at 0, until the shared count loads', async () => {
    mocks.serverUnread = 0
    const { container } = render(await InboxCard({ ctx }))
    expect(hero(container, 0)?.className).toContain('text-gray-400')
    expect(dimmed(container)).toBe(true)
    expect(card(container).querySelector('h3')?.className).toContain('text-gray-400')
  })

  it('shows the server count, not dimmed, with unread notifications', async () => {
    mocks.serverUnread = 3
    const { container } = render(await InboxCard({ ctx }))
    expect(hero(container, 3)?.className).toContain('text-amber-600')
    expect(dimmed(container)).toBe(false)
    expect(card(container).querySelector('h3')?.className).toContain('text-gray-900')
  })

  it('follows a non-zero shared count over the server one', async () => {
    mocks.serverUnread = 4
    mocks.live = 7
    const { container } = render(await InboxCard({ ctx }))
    expect(hero(container, 7)?.className).toContain('text-amber-600')
    expect(hero(container, 4)).toBeUndefined()
  })

  it('dims as soon as the shared count drops to 0 (bell "Mark all read")', async () => {
    mocks.serverUnread = 3
    mocks.live = 3
    const el = await InboxCard({ ctx })
    const { container, rerender } = render(el)
    expect(dimmed(container)).toBe(false)
    mocks.live = 0
    rerender(cloneElement(el)) // the shared count changed: the card re-renders
    expect(hero(container, 0)?.className).toContain('text-gray-400')
    expect(dimmed(container)).toBe(true)
  })

  it('brightens as soon as a notification arrives on a card rendered at 0', async () => {
    mocks.serverUnread = 0
    mocks.live = 0
    const el = await InboxCard({ ctx })
    const { container, rerender } = render(el)
    expect(dimmed(container)).toBe(true)
    mocks.live = 1
    rerender(cloneElement(el)) // the shared count changed: the card re-renders
    expect(hero(container, 1)?.className).toContain('text-amber-600')
    expect(dimmed(container)).toBe(false)
    expect(card(container).querySelector('h3')?.className).toContain('text-gray-900')
  })
})

describe('CardShell empty', () => {
  it('leaves a heroSlot card undimmed when the caller does not say empty', () => {
    const { container } = render(
      <CardShell cardKey="k" title="T" subtitle="s" heroSlot={<span>0</span>}>x</CardShell>,
    )
    expect(dimmed(container)).toBe(false)
  })

  it('still dims a heroNum card at 0 without the prop', () => {
    const { container } = render(<CardShell cardKey="k" title="T" subtitle="s" heroNum={0}>x</CardShell>)
    expect(dimmed(container)).toBe(true)
  })

  it('lets an explicit empty={false} win over heroNum 0', () => {
    const { container } = render(<CardShell cardKey="k" title="T" subtitle="s" heroNum={0} empty={false}>x</CardShell>)
    expect(dimmed(container)).toBe(false)
  })
})
