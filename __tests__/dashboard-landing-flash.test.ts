import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockRedirect = vi.fn()
const mockGetDisplayPrefs = vi.fn()
const mockGetCurrentUserRoles = vi.fn()

vi.mock('next/navigation', () => ({
  redirect: (to: string) => mockRedirect(to),
}))
vi.mock('@/lib/settings/get-display-prefs', () => ({
  getDisplayPrefs: () => mockGetDisplayPrefs(),
  getCurrentUserRoles: () => mockGetCurrentUserRoles(),
}))

import DashboardPage from '@/app/dashboard/page'

/** /dashboard is a pure redirect to the caller's landing page, so anything in
 *  its query string is dropped unless carried deliberately. */
async function landOn(search: { flash?: string | string[] } = {}) {
  await DashboardPage({ searchParams: Promise.resolve(search) })
  return mockRedirect.mock.calls.at(-1)?.[0] as string
}

beforeEach(() => {
  mockRedirect.mockReset()
  mockGetDisplayPrefs.mockReset().mockResolvedValue({ defaultLandingPath: null })
  mockGetCurrentUserRoles.mockReset().mockResolvedValue(['guard'])
})

describe('/dashboard landing redirect', () => {
  it('still resolves to the role home when there is no flash', async () => {
    expect(await landOn()).toBe('/dashboard/reports/guard')
  })

  it('carries ?flash= through to the page the user actually lands on', async () => {
    expect(await landOn({ flash: 'accessibility_submitted' }))
      .toBe('/dashboard/reports/guard?flash=accessibility_submitted')
  })

  it('carries the flash onto a configured landing path too', async () => {
    mockGetDisplayPrefs.mockResolvedValue({ defaultLandingPath: '/dashboard/notifications' })
    expect(await landOn({ flash: 'saved' }))
      .toBe('/dashboard/notifications?flash=saved')
  })

  it('takes the first value when ?flash= is repeated', async () => {
    expect(await landOn({ flash: ['saved', 'deleted'] }))
      .toBe('/dashboard/reports/guard?flash=saved')
  })

  it('drops a junk flash rather than reflecting it into the URL', async () => {
    expect(await landOn({ flash: '../../evil' })).toBe('/dashboard/reports/guard')
    expect(await landOn({ flash: '<script>' })).toBe('/dashboard/reports/guard')
    expect(await landOn({ flash: 'x'.repeat(200) })).toBe('/dashboard/reports/guard')
  })
})
