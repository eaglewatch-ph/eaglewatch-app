// @vitest-environment jsdom
// A pin that is exact but wrong is not in the needs-attention list: `?site=` must still show it and let it be moved.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const h = vi.hoisted(() => ({ setPin: vi.fn(), precision: 'rooftop' }))
const SITE = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Alpha Mall', city: 'Makati', area: 'NCR', address_1: null,
  latitude: 14.5, longitude: 121, geocode_source: 'google', geocode_stale: false, geocoded_at: null,
}

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/clients/detachments/geocoding',
  useSearchParams: () => new URLSearchParams(`site=${SITE.id}`),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        in: () => ({ order: async () => ({ data: [{ ...SITE, geocode_precision: h.precision }], error: null }) }),
        eq: (_column: string, id: string) => ({
          in: () => ({
            maybeSingle: async () => ({ data: id === SITE.id ? { ...SITE, geocode_precision: h.precision } : null, error: null }),
          }),
        }),
      }),
    }),
  }),
}))
vi.mock('../../geocode-actions', () => ({
  runBatchGeocode: vi.fn(), runSingleGeocode: vi.fn(), confirmPlacesSuggestion: vi.fn(),
  setDetachmentLocationFromMapsLink: (...a: unknown[]) => h.setPin(...a),
}))

import GeocodingPage from '../page'

beforeEach(() => { h.setPin.mockReset(); h.precision = 'rooftop'; stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function setPin(link: string) {
  render(await GeocodingPage({ searchParams: Promise.resolve({ site: SITE.id }) }))
  const user = userEvent.setup()
  await user.type(screen.getByPlaceholderText('Paste Google Maps link or lat,lng'), link)
  await user.click(screen.getByRole('button', { name: 'Set pin' }))
}

describe('geocoding page: find any site', () => {
  it('shows an exactly pinned site with its current pin and saves a new one for it', async () => {
    h.setPin.mockResolvedValue({ ok: true, precision: 'manual' })
    await setPin('14.6, 121.1')
    expect(await screen.findByText('Saved — pin locked to your link.')).toBeTruthy()
    expect(h.setPin).toHaveBeenCalledWith(SITE.id, '14.6, 121.1')
    expect(screen.getByText('Current pin: 14.500000, 121.000000')).toBeTruthy()
    // A lookup here would replace the exact pin.
    expect(screen.queryByRole('button', { name: 'Re-geocode' })).toBeNull()
  })

  it('shows fixed text, never the error, when the save is rejected', async () => {
    h.setPin.mockRejectedValue(new Error('socket hang up'))
    await setPin('14.6, 121.1')
    expect(await screen.findByText('Set pin failed — check your connection and try again. It may already be saved.')).toBeTruthy()
    expect(screen.queryByText(/socket hang up/)).toBeNull()
  })

  it('gives a site that also needs attention one editor, not a second one in the list below', async () => {
    h.precision = 'approximate'
    render(await GeocodingPage({ searchParams: Promise.resolve({ site: SITE.id }) }))
    expect(screen.getAllByPlaceholderText('Paste Google Maps link or lat,lng')).toHaveLength(1)
    // The only list left is the found site's: no empty box, and no all-clear while the site still needs attention.
    expect(screen.getAllByRole('list')).toHaveLength(1)
    expect(screen.queryByText(/All active sites are precisely mapped/)).toBeNull()
  })
})
