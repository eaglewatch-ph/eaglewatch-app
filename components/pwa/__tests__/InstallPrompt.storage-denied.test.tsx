// Regression: a guard on Chrome for Android with "Cookies and site data"
// blocked for the origin saw the global-error screen on EVERY page
// ("Failed to read the 'localStorage' property from 'Window': Access is
// denied for this document"). InstallPrompt renders in the ROOT layout, so
// its throw had no nested boundary above it and fell through to
// app/global-error.tsx — the whole app was unusable, for a banner that is
// pure nice-to-have.
//
// Chrome throws on the PROPERTY READ itself, not on getItem — so a
// `typeof localStorage === 'undefined'` probe throws too. These tests model
// that by making the accessor throw.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import InstallPrompt from '@/components/pwa/InstallPrompt'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))

const ORIGINAL = Object.getOwnPropertyDescriptor(window, 'localStorage')

function denyStorage() {
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    get() {
      throw new DOMException(
        "Failed to read the 'localStorage' property from 'Window': Access is denied for this document.",
        'SecurityError',
      )
    },
  })
}

beforeEach(() => {
  // Android/Chromium, not standalone, not iOS.
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), onchange: null, dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
})

afterEach(() => {
  cleanup()
  if (ORIGINAL) Object.defineProperty(window, 'localStorage', ORIGINAL)
  vi.restoreAllMocks()
})

describe('InstallPrompt with site data blocked', () => {
  it('mounts without throwing when reading localStorage is denied', () => {
    denyStorage()
    expect(() => render(<InstallPrompt />)).not.toThrow()
  })

  it('still offers the install banner when the dismissal flag is unreadable', async () => {
    denyStorage()
    render(<InstallPrompt />)
    await act(async () => { window.dispatchEvent(new Event('beforeinstallprompt')) })
    expect(screen.getByRole('dialog', { name: /install eaglewatch app/i })).toBeInTheDocument()
  })

  it('dismissing does not throw when writing to localStorage is denied', async () => {
    denyStorage()
    render(<InstallPrompt />)
    await act(async () => { window.dispatchEvent(new Event('beforeinstallprompt')) })
    const dismiss = screen.getByRole('button', { name: /dismiss install prompt/i })
    expect(() => fireEvent.click(dismiss)).not.toThrow()
  })
})

// Regression: dismiss() schedules a 200ms fade-out timer. If the component
// unmounts first (a route change, or test cleanup) that timer must die with it
// — left alive it fired after the jsdom window was torn down and React's update
// scheduling threw an unhandled "window is not defined" that failed a whole
// full-suite run.
describe('InstallPrompt dismiss timer', () => {
  it('does not leave the 200ms hide timer running after unmount', async () => {
    vi.useFakeTimers()
    try {
      denyStorage()
      const { unmount } = render(<InstallPrompt />)
      await act(async () => { window.dispatchEvent(new Event('beforeinstallprompt')) })
      fireEvent.click(screen.getByRole('button', { name: /dismiss install prompt/i }))
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      unmount()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
