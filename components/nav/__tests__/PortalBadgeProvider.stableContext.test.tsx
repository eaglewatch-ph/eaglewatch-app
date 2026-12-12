import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

// #1452: the portal's badge counts arrive from fetches after mount. If they are published as a context value,
// the value changes above the page's still-dehydrated Suspense boundary and React client-renders that boundary
// (a duplicate of the streamed page). No context created by the two providers may change identity when the
// counts land; readers (usePortalBadges / useUnreadNotifications) must still see them.
const created = vi.hoisted(() => [] as import('react').Context<unknown>[])
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    createContext: ((...args: Parameters<typeof actual.createContext>) => {
      const c = actual.createContext(...args)
      created.push(c as import('react').Context<unknown>)
      return c
    }) as typeof actual.createContext,
  }
})

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    rpc: async () => ({ data: 4, error: null }),
    from: () => {
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = () => q
      q.is = () => q
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ count: 7, error: null }).then(resolve)
      return q
    },
  }),
}))

import { use } from 'react'
import { PortalBadgeProvider, usePortalBadges } from '../PortalBadgeProvider'
import { useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'

afterEach(cleanup)

let spyRenders = 0
// A plain child that consumes every context in play: it re-renders only if one of their values changes.
function ContextSpy() {
  spyRenders += 1
  for (const c of created) use(c) // use() may sit in a loop; useContext may not
  return null
}
function Reader() {
  const b = usePortalBadges()
  const u = useUnreadNotifications()
  return <output data-testid="badges">{JSON.stringify({ ...b, unread: u.unread })}</output>
}
const badges = () => JSON.parse(screen.getByTestId('badges').textContent!)

describe('PortalBadgeProvider contexts stay stable while counts arrive', () => {
  it('no context value changes when the counts land, yet the hook readers see them', async () => {
    spyRenders = 0
    render(
      <PortalBadgeProvider userId="u1" isAdmin>
        <ContextSpy />
        <Reader />
      </PortalBadgeProvider>,
    )
    expect(created.length).toBeGreaterThan(0)
    expect(badges()).toMatchObject({ unreadNotifications: 0, pendingRequests: 0, unread: null })

    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(badges()).toMatchObject({ unreadNotifications: 7, pendingRequests: 4, unread: 7 })
    expect(spyRenders).toBe(1)
  })
})
