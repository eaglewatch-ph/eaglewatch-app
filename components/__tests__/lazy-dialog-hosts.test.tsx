/**
 * @vitest-environment jsdom
 */
// The three layout-level dialogs split out through LazyDialog: the Activity drawer
// (admin layout), the Broadcast Announcement modal (admin landing) and the
// supervisors-portal "More" sheet. Each inner module must not be evaluated until
// its dialog first opens, the real inner must render once it has loaded, and
// closing must hand focus back to the opener — none of the openers is a Radix
// trigger, so before the split focus fell to <body>.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const evaluated = vi.hoisted(() => ({ drawer: 0, broadcast: 0, more: 0 }))
const activity = vi.hoisted(() => ({ reset: vi.fn(), load: vi.fn(async () => ({ events: [], asOfMs: 0 })) }))

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/supervisors-portal/guards',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: vi.fn(async () => {}) }))
vi.mock('@/lib/hooks/useRealtimeNewCount', () => ({ useRealtimeNewCount: () => ({ count: 0, reset: activity.reset }) }))
vi.mock('@/app/dashboard/admin/activity/actions', () => ({
  loadRecentActivity: activity.load,
  loadMoreActivity: vi.fn(async () => []),
}))
vi.mock('@/lib/dashboard/actions/owner-announcement', () => ({ postOwnerAnnouncement: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/components/nav/PortalBadgeProvider', () => ({
  usePortalBadges: () => ({ unreadNotifications: 0, pendingRequests: 0, expiringDocs: 0, expiredDocs: 0 }),
}))

vi.mock('@/components/dashboard/activity/ActivityDrawer', async (importActual) => {
  evaluated.drawer += 1
  return importActual()
})
vi.mock('@/components/dashboard/launchpad/BroadcastAnnouncementModal', async (importActual) => {
  evaluated.broadcast += 1
  return importActual()
})
vi.mock('@/components/nav/SupervisorsPortalMoreSheet', async (importActual) => {
  evaluated.more += 1
  return importActual()
})

import { ActivityDrawerHost } from '@/components/dashboard/activity/ActivityDrawerHost'
import PowerUserRow from '@/components/dashboard/launchpad/PowerUserRow'
import SupervisorsPortalBottomBar from '@/components/nav/SupervisorsPortalBottomBar'
import type { AdminAccess } from '@/lib/dashboard/launchpad/types'

// jsdom has no layout; stub what focus-fallback reads (as CmdKDialogLazy.test does).
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })
beforeEach(() => {
  localStorage.clear()
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(async () => {
  cleanup()
  // Radix fires its close auto-focus from a 0ms timer AFTER unmount.
  await new Promise((r) => setTimeout(r, 5))
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const superAdmin = { roles: ['super_admin'], isSuperAdmin: true, classifications: [] } as unknown as AdminAccess

const cases = [
  {
    name: 'Activity drawer',
    key: 'drawer' as const,
    ui: () => <ActivityDrawerHost userId="u1" />,
    opener: () => screen.getByRole('button', { name: 'Recent activity' }),
    heading: 'Recent activity',
  },
  {
    name: 'Broadcast Announcement modal',
    key: 'broadcast' as const,
    ui: () => <PowerUserRow access={superAdmin} />,
    opener: () => screen.getByRole('button', { name: /Broadcast Announcement/ }),
    heading: 'Broadcast Announcement',
  },
  {
    name: 'supervisors-portal More sheet',
    key: 'more' as const,
    ui: () => <SupervisorsPortalBottomBar />,
    opener: () => screen.getByRole('button', { name: /^More/ }),
    heading: 'More',
  },
]

describe('lazy layout dialogs', () => {
  for (const c of cases) {
    it(`${c.name}: loads on first open, then Escape returns focus to the opener`, async () => {
      const before = evaluated[c.key]
      render(c.ui())
      expect(evaluated[c.key]).toBe(before)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByRole('alertdialog')).toBeNull()

      const opener = c.opener()
      opener.focus()
      fireEvent.click(opener)

      const heading = await screen.findByRole('heading', { name: c.heading })
      expect(evaluated[c.key]).toBe(before + 1)

      fireEvent.keyDown(heading, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('heading', { name: c.heading })).toBeNull())
      await waitFor(() => expect(document.activeElement).toBe(opener))
    })
  }

  // The drawer runs its open side-effects in an effect on the `open` prop. Through
  // LazyDialog it first mounts already open, so that effect must still fire then.
  it("Activity drawer: the first (lazy) open still fetches, clears the badge and stamps last-seen", async () => {
    activity.reset.mockClear()
    activity.load.mockClear()
    render(<ActivityDrawerHost userId="u1" />)
    expect(localStorage.getItem("ew-activity-last-seen:u1")).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Recent activity" }))
    await screen.findByRole("heading", { name: "Recent activity" })

    await waitFor(() => expect(activity.load).toHaveBeenCalledTimes(1))
    expect(activity.reset).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem("ew-activity-last-seen:u1")).not.toBeNull()
  })
})
