// @vitest-environment jsdom
// The adoption funnel panel: a failed funnel read (RenewalsTab hands it null) shows the failed-read alert with Retry, never an empty or zero funnel;
// with data it opens and closes from its header.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

const h = vi.hoisted(() => ({ refresh: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: h.refresh, replace: vi.fn() }) }))
vi.mock('../funnel-queries', () => ({}))

import AdoptionFunnelPanel from '../AdoptionFunnelPanel'

const DATA = {
  awaitingFirstFiring: true, today: '2026-12-08', cycles: [], verdict: null, weekly: [], rejectReasons: [],
  coverage: { needingRenewal: 10, reachable: 6, noAccount: 4, neverSignedIn: 1, dormant: 2, active: 3 },
  coverageVerdict: { kind: 'coverage_ok', reachRate: 0.6 },
} as never

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('AdoptionFunnelPanel', () => {
  // Catches: a failed funnel read printed as an empty / zero funnel, or no way to retry it.
  it('null data says the funnel could not load, offers Retry (a probed refresh) and shows no funnel body', async () => {
    render(<AdoptionFunnelPanel data={null} />)
    expect(screen.getByText('Adoption funnel')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load the adoption funnel")
    expect(screen.queryByText(/Coverage — who can even be reached/)).toBeNull()
    await expectNotRefreshed(h.refresh)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await expectRefreshed(h.refresh)
  })

  // Catches: the header losing its expanded state (a screen reader hears no open / closed), or the body mounting while closed.
  it('starts closed and the header toggles aria-expanded and the body', () => {
    render(<AdoptionFunnelPanel data={DATA} />)
    const header = screen.getByRole('button', { name: /Adoption funnel/ })
    expect(header.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText(/Coverage — who can even be reached/)).toBeNull()
    fireEvent.click(header)
    expect(header.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText(/Coverage — who can even be reached/)).toBeTruthy()
  })
})
