import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const search = vi.hoisted(() => ({ current: '' }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(search.current) }))

const rpc = vi.hoisted(() => vi.fn())
// The doc201 read's rows: one expired record per guard listed here.
const docs = vi.hoisted(() => ({ expiredGuards: [] as string[] }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    rpc,
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'in', 'not', 'lte', 'order', 'range']) q[m] = () => q
      q.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({
          count: 7,
          data: docs.expiredGuards.map((employee_id) => ({ employee_id, expiry_date: '2000-01-01' })),
          error: null,
        }).then(resolve)
      return q
    },
  }),
}))

import { use } from 'react'
import { PortalBadgeProvider, usePortalBadges } from '../PortalBadgeProvider'
import { useUnreadNotifications } from '@/components/notifications/UnreadNotificationsProvider'

beforeEach(() => {
  search.current = ''
  docs.expiredGuards = []
  rpc.mockReset().mockResolvedValue({ data: 4, error: null })
})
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

describe('PortalBadgeProvider counts the scope on screen', () => {
  const supervisors = [
    { id: 's1', detachmentIds: ['a', 'b'] },
    { id: 's2', detachmentIds: ['c'] },
  ]
  const tree = (isAdmin: boolean, detachmentIds: string[] = []) => (
    <PortalBadgeProvider userId="u1" isAdmin={isAdmin} detachmentIds={detachmentIds} supervisors={supervisors}>
      <Reader />
    </PortalBadgeProvider>
  )
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })
  const asked = () => rpc.mock.calls.map(([, args]) => args.p_detachment_ids)

  // Failure caught: "See it as they do" badges showing every site's requests.
  it('an admin previewing a supervisor asks for that supervisor’s sites only', async () => {
    search.current = 'view=s1&det=a'
    render(tree(true))
    await settle()
    expect(asked()).toEqual([['a', 'b']])
  })

  // Failure caught: the next supervisor's preview wearing the previous one's badges while its own counts load.
  it('switching the previewed supervisor drops the old numbers until the new ones land', async () => {
    search.current = 'view=s1'
    docs.expiredGuards = ['g1', 'g2']
    const view = render(tree(true))
    await settle()
    expect(badges()).toMatchObject({ pendingRequests: 4, expiredDocs: 2 })

    let land!: (v: unknown) => void
    rpc.mockReturnValue(new Promise((r) => { land = r }))
    docs.expiredGuards = ['g3']
    search.current = 'view=s2'
    view.rerender(tree(true))
    expect(badges()).toMatchObject({ pendingRequests: 0, expiredDocs: 0 })

    await act(async () => { land({ data: 1, error: null }) })
    await settle()
    expect(badges()).toMatchObject({ pendingRequests: 1, expiredDocs: 1 })
  })

  // Failure caught: a supervisor editing ?view= in the URL to read another supervisor's counts.
  it('a non-admin with ?view= in the URL still counts their own sites', async () => {
    search.current = 'view=s2'
    render(tree(false, ['own']))
    await settle()
    expect(asked()).toEqual([['own']])
  })
})
