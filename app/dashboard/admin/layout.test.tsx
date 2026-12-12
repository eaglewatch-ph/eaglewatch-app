import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// R3-B1 settle test: does app/dashboard/admin/layout.tsx keep a user whose ONLY
// role is `discipline_officer` out of /dashboard/admin/* (where the discipline
// cases page and GuardExplanationUpload live)?
//
// Only the auth/profile BOUNDARY is faked (the Supabase client that
// getAuthUser / getMyProfile read through). requireAdmin, getAuthUser,
// getMyProfile and isAdminRole all run for real, so the role check is exercised.

let roles: string[] = []
let pauseState: Promise<{ paused: boolean; until: string | null }> = Promise.resolve({ paused: false, until: null })
const bannerSpy = vi.fn()
const redirectMock = vi.fn((url: string) => {
  throw new Error(`NEXT_REDIRECT_MOCK:${url}`)
})

vi.mock('next/navigation', () => ({ redirect: (url: string) => redirectMock(url) }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getClaims: async () => ({ data: { claims: { sub: 'user-1', email: 'do@example.test', app_metadata: {} } } }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              id: 'user-1',
              full_name: 'Test User',
              email: 'do@example.test',
              roles,
              admin_classifications: [],
              manager_classifications: [],
              status: 'active',
            },
          }),
        }),
      }),
    }),
  }),
}))

// Post-gate dependencies and heavy client shells: not under test.
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null }))
vi.mock('@/lib/notifications/email-pause', () => ({ getEmailPauseState: () => pauseState }))
vi.mock('@/components/dashboard/launchpad/RecentsTracker', () => ({ default: () => null }))
vi.mock('@/components/dashboard/QuickCreateFab', () => ({ default: () => null }))
vi.mock('@/lib/hooks/useDashboardRealtime', () => ({
  DashboardRealtimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/dashboard/activity/ActivityDrawerHost', () => ({ ActivityDrawerHost: () => null }))
vi.mock('@/components/ui/tooltip-provider-shell', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('./EmailPausedBanner', () => ({
  EmailPausedBanner: (props: { until: string | null; canResume: boolean }) => {
    bannerSpy(props)
    return <div data-testid="email-paused-banner" />
  },
}))
vi.mock('@/components/RootWidgetBoundary', () => ({
  RootWidgetBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('@/components/admin/IdofSavedNotice', () => ({ IdofSavedNotice: () => null }))

import AdminLayout from './layout'

// Server-renders the tree to completion, resolving async server components inside Suspense.
async function renderToHtml(node: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(node)
  await stream.allReady
  return new Response(stream).text()
}

const child = <div data-testid="discipline-cases-page" />

describe('AdminLayout role gate', () => {
  beforeEach(() => {
    redirectMock.mockClear()
    bannerSpy.mockClear()
    pauseState = Promise.resolve({ paused: false, until: null })
  })

  it('a user whose only role is discipline_officer is redirected to /dashboard/overview and children never render', async () => {
    roles = ['discipline_officer']
    await expect(AdminLayout({ children: child })).rejects.toThrow('NEXT_REDIRECT_MOCK:/dashboard/overview')
    expect(redirectMock).toHaveBeenCalledTimes(1)
    expect(redirectMock).toHaveBeenCalledWith('/dashboard/overview')
    // The banner must never mount for a denied user (it would mean it moved above the gate).
    expect(bannerSpy).not.toHaveBeenCalled()
  })

  it('discipline_officer plus admin passes the gate and renders children (not vacuous)', async () => {
    roles = ['discipline_officer', 'admin']
    const html = renderToStaticMarkup(await AdminLayout({ children: child }))
    expect(redirectMock).not.toHaveBeenCalled()
    expect(html).toContain('data-testid="discipline-cases-page"')
  })

  it('a paused flag still shows the banner for an admin (the loader streams it in)', async () => {
    roles = ['admin']
    pauseState = Promise.resolve({ paused: true, until: null })
    const html = await renderToHtml(await AdminLayout({ children: child }))
    expect(html).toContain('data-testid="email-paused-banner"')
    expect(html).toContain('data-testid="discipline-cases-page"')
  })

  it('does not await the pause read before returning the page (a slow app_settings read must not delay first paint)', async () => {
    roles = ['admin']
    pauseState = new Promise(() => {}) // never settles
    const tree = await AdminLayout({ children: child })
    expect(renderToStaticMarkup(tree)).toContain('data-testid="discipline-cases-page"')
    expect(bannerSpy).not.toHaveBeenCalled()
  })
})
