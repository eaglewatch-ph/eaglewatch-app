/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// R2-F2: every server action that a session-less POST reaches is answered by the middleware's 401, so any page's error
// boundary can receive the signed-out rejection. Each boundary shows the signed-out note + a Sign in link and does NOT
// report it to Sentry; any other error keeps today's behaviour.

const capture = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy: capture }))

import AdminError from '@/app/dashboard/admin/error'
import SupervisorsPortalError from '@/app/dashboard/supervisors-portal/error'
import ReportsError from '@/app/dashboard/reports/error'
import GlobalError from '@/app/global-error'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

afterEach(() => { cleanup(); capture.mockClear(); vi.restoreAllMocks() })

const boundaries = [
  ['admin', AdminError],
  ['supervisors-portal', SupervisorsPortalError],
  ['reports', ReportsError],
  ['global', GlobalError],
] as const

describe.each(boundaries)('%s error boundary', (_name, Boundary) => {
  it('a signed-out rejection shows the note and a Sign in link, and is not reported', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<Boundary error={new Error(SIGNED_OUT_BODY)} reset={() => {}} />, { container: document.documentElement })
    expect(screen.getByText(SIGNED_OUT_NOTE)).toBeTruthy()
    const link = screen.getByRole('link', { name: 'Sign in' })
    expect(link.getAttribute('href')).toBe('/login')
    expect(screen.queryByText(/unexpected error/i)).toBeNull()
    expect(capture).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalledWith(expect.stringContaining('Error]'), expect.anything())
  })

  it('any other error is still reported and shows the usual card', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<Boundary error={new Error('kaboom')} reset={() => {}} />, { container: document.documentElement })
    expect(screen.queryByText(SIGNED_OUT_NOTE)).toBeNull()
    expect(capture).toHaveBeenCalledTimes(1)
  })
})
