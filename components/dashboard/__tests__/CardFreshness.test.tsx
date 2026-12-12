// components/dashboard/__tests__/CardFreshness.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { CardFreshness } from '@/components/dashboard/CardFreshness'

describe('<CardFreshness>', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('renders fresh color when asOfMs is < 1 minute ago', () => {
    const now = Date.now()
    vi.setSystemTime(now)
    render(<CardFreshness asOfMs={now - 30_000} initialNowMs={now} />)
    const span = screen.getByTestId('card-freshness')
    expect(span.className).toMatch(/text-green-600/)
  })

  it('renders stale color when asOfMs is 1-5 minutes ago', () => {
    const now = Date.now()
    vi.setSystemTime(now)
    render(<CardFreshness asOfMs={now - 2 * 60_000} initialNowMs={now} />)
    const span = screen.getByTestId('card-freshness')
    expect(span.className).toMatch(/text-amber-600/)
  })

  it('renders outdated color when asOfMs is > 5 minutes ago', () => {
    const now = Date.now()
    vi.setSystemTime(now)
    render(<CardFreshness asOfMs={now - 10 * 60_000} initialNowMs={now} />)
    const span = screen.getByTestId('card-freshness')
    expect(span.className).toMatch(/text-red-600/)
  })

  it('transitions from fresh to stale as time advances', async () => {
    const start = Date.now()
    vi.setSystemTime(start)
    render(<CardFreshness asOfMs={start} initialNowMs={start} />)
    expect(screen.getByTestId('card-freshness').className).toMatch(/text-green-600/)
    await act(async () => { vi.setSystemTime(start + 90_000); vi.advanceTimersByTime(30_000) })
    expect(screen.getByTestId('card-freshness').className).toMatch(/text-amber-600/)
  })

  // The first render must depend only on props (asOfMs, initialNowMs) — never
  // on the device clock — or a server/phone clock mismatch fails hydration.
  it('renders the same markup on first paint whatever the device clock says', () => {
    const asOfMs = Date.parse('2026-09-27T10:00:00Z')
    const initialNowMs = asOfMs + 30_000
    vi.setSystemTime(initialNowMs)
    const a = renderToString(<CardFreshness asOfMs={asOfMs} initialNowMs={initialNowMs} />)
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = renderToString(<CardFreshness asOfMs={asOfMs} initialNowMs={initialNowMs} />)
    expect(b).toBe(a)
  })
})
