import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const m = vi.hoisted(() => ({ signInWithOAuth: vi.fn(async (_o: unknown) => ({ error: null })) }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { signInWithOAuth: m.signInWithOAuth } }) }))

import LoginButton from './LoginButton'

beforeEach(() => {
  m.signInWithOAuth.mockClear()
  document.cookie = 'ew_login_next=; Max-Age=0; Path=/'
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// Catches (#3368): the page a person's link pointed to never reaching /auth/callback, so every Google sign-in landed on /dashboard.
describe('LoginButton return path', () => {
  it('hands the return path to the callback in a cookie and keeps redirectTo bare', async () => {
    const set = vi.spyOn(document, 'cookie', 'set')
    render(<LoginButton next="/dashboard/reports?x=1&y=2" />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(m.signInWithOAuth).toHaveBeenCalled())
    expect(m.signInWithOAuth.mock.calls[0][0]).toMatchObject({ options: { redirectTo: `${window.location.origin}/auth/callback` } })
    const written = set.mock.calls.map((c) => c[0]).find((c) => c.startsWith('ew_login_next='))!
    expect(written).toContain(`ew_login_next=${encodeURIComponent('/dashboard/reports?x=1&y=2')}`)
    expect(written).toContain('Path=/auth/callback')
    expect(written).toContain('Max-Age=600')
    expect(written).toContain('SameSite=Lax')
    set.mockRestore()
  })

  it('clears a stale cookie when there is no return path', async () => {
    const set = vi.spyOn(document, 'cookie', 'set')
    render(<LoginButton next={null} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(m.signInWithOAuth).toHaveBeenCalled())
    const written = set.mock.calls.map((c) => c[0]).find((c) => c.startsWith('ew_login_next='))!
    expect(written).toContain('Max-Age=0')
    expect(written).toContain('Path=/auth/callback')
    set.mockRestore()
  })
})

// A phone holding only the other person's Google session would sign straight back in as them (#397).
describe('LoginButton account chooser', () => {
  const options = async (next: string | null) => {
    render(<LoginButton next={next} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(m.signInWithOAuth).toHaveBeenCalled())
    return (m.signInWithOAuth.mock.calls[0][0] as { options: { queryParams?: unknown } }).options
  }

  it('asks which account to use on the way back to the moved-phone check', async () => {
    expect((await options('/dashboard/moved?to=%2Fdashboard&who=0123456789abcdef')).queryParams).toEqual({ prompt: 'select_account' })
  })

  it.each([null, '/dashboard/notifications', '/dashboard/moved-something'])('leaves the sign-in for next=%s as it was', async (next) => {
    expect((await options(next)).queryParams).toBeUndefined()
  })
})
