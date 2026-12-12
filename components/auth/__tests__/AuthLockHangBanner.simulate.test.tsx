/**
 * @vitest-environment jsdom
 */
// Dev-only trigger: `?simulate-auth-lock-hang=1` raises the hang flag so the banner can be seen and checked without a
// real stuck auth lock. It must do nothing in production builds, and never report or open the upload skip window.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen } from '@testing-library/react'

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getSession: () => new Promise(() => {}) } }) }))
const { addBreadcrumbLazy, reportUploadRecovery } = vi.hoisted(() => ({ addBreadcrumbLazy: vi.fn(), reportUploadRecovery: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy }))
vi.mock('@/lib/monitoring/report-upload-recovery', () => ({ reportUploadRecovery }))

import AuthLockHangBanner from '@/components/auth/AuthLockHangBanner'
import { _resetAuthLockHangForTests, getAuthLockHangSource } from '@/lib/supabase/auth-lock-health'
import { shouldSkipBrowserSession } from '@/lib/storage/upload-token-client'

beforeEach(() => { _resetAuthLockHangForTests(); addBreadcrumbLazy.mockClear(); reportUploadRecovery.mockClear() })
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  window.history.replaceState({}, '', '/')
})

describe('AuthLockHangBanner ?simulate-auth-lock-hang=1', () => {
  it('development: the param shows the banner, without a report or an upload skip window', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    window.history.replaceState({}, '', '/dashboard?simulate-auth-lock-hang=1')
    render(<AuthLockHangBanner />)
    await act(async () => {})
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(getAuthLockHangSource()).toBe('simulated')
    expect(reportUploadRecovery).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(shouldSkipBrowserSession()).toBe(false)
  })

  it('development: without the param (or another value) the banner stays hidden', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    window.history.replaceState({}, '', '/dashboard?simulate-auth-lock-hang=0')
    render(<AuthLockHangBanner />)
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('production: the param does nothing', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    window.history.replaceState({}, '', '/dashboard?simulate-auth-lock-hang=1')
    render(<AuthLockHangBanner />)
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
    expect(getAuthLockHangSource()).toBeNull()
  })
})
