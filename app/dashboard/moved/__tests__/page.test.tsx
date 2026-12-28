// The identity check a phone lands on after moving from the old address (#397). Without it, a shared phone still
// signed in here as someone else would open their dashboard for the guard who was moved.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) } }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'account-a', email: null }),
  getMyProfile: async () => ({ full_name: 'Demo Guard A' }),
}))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ HideBreadcrumbs: () => null }))
vi.mock('@/app/(auth)/signout-action', () => ({ signOutAction: async () => {} }))
vi.mock('@/lib/offline/use-online-status', () => ({ useOnlineStatus: () => true }))
vi.mock('@/lib/offline/use-queue-pending', () => ({
  useQueuePending: () => ({ pending: 0, sending: false, loaded: true }),
  countWaiting: async () => 0,
}))

import MovedPage from '../page'
import { accountTag } from '@/lib/auth/account-tag'
import { movedUrl } from '@/lib/moved-address'
import { sanitizeNextPath } from '@/lib/safe-redirect'

const open = (params: { to?: string; who?: string }) => MovedPage({ searchParams: Promise.resolve(params) })
const MINE = accountTag('account-a')

afterEach(cleanup)

describe('/dashboard/moved', () => {
  it('sends the same account on to its page, also after a signed-out /login?next= round trip', async () => {
    const url = new URL(movedUrl('/dashboard/reports/guard/soundoff', '?tab=mine&q=a%20b', MINE))
    const sent = `${url.pathname}${url.search}`
    expect(sanitizeNextPath(sent)).toBe(sent)
    const login = new URL('/login', url)
    login.searchParams.set('next', sent)
    const back = new URL(sanitizeNextPath(login.searchParams.get('next'))!, url.origin)
    await expect(open(Object.fromEntries(back.searchParams))).rejects.toThrow('REDIRECT /dashboard/reports/guard/soundoff?tab=mine&q=a%20b')
  })

  it('asks a different account instead of redirecting', async () => {
    render(await open({ to: '/dashboard/notifications', who: accountTag('account-b') }))
    expect(screen.getByRole('heading', { name: 'Is this you?' })).toBeTruthy()
    expect(screen.getByText(/signed in to the new EagleWatch address as Demo Guard A/)).toBeTruthy()
    // The language choice did not come along from the old address: a Taglish reader must not get English only.
    expect(screen.getByText(/Naka-sign in ang phone na ito .* bilang Demo Guard A/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Sign in with my own account' }).getAttribute('type')).toBe('submit')
    expect(screen.getByRole('link', { name: 'Continue as Demo Guard A' }).getAttribute('href')).toBe('/dashboard/notifications')
  })

  // Catches: signing out of the other person's account and coming back to a dashboard that is never compared.
  it('carries this check through "Sign in with my own account"', async () => {
    const who = accountTag('account-b')
    render(await open({ to: '/dashboard/notifications?tab=a%20b', who }))
    const form = screen.getByRole('button', { name: 'Sign in with my own account' }).closest('form')!
    const next = String(new FormData(form).get('next'))
    expect(sanitizeNextPath(next)).toBe(next)
    const url = new URL(next, 'http://localhost')
    expect(url.pathname).toBe('/dashboard/moved')
    expect(Object.fromEntries(url.searchParams)).toEqual({ to: '/dashboard/notifications?tab=a%20b', who })
  })

  it.each(['https://evil.example/x', '//evil.example', '/dashboard/moved', '/dashboard/x/../moved/?to=%2Fdashboard'])(
    'never follows to=%s', async (to) => {
      await expect(open({ to, who: MINE })).rejects.toThrow(/^REDIRECT \/dashboard$/)
    })

  it.each([undefined, 'not-a-tag'])('goes to the dashboard when who is %s', async (who) => {
    await expect(open({ to: '/dashboard/notifications', who })).rejects.toThrow(/^REDIRECT \/dashboard$/)
  })
})
