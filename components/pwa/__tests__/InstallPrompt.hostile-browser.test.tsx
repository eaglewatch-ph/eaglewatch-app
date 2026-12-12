// The remaining throw surfaces in the one root-layout widget that has any.
//
// #1168 closed the localStorage read. The audit that followed found two more
// in the same file, both the same shape — an unguarded browser API reached
// from a component that renders in the ROOT layout, where no nested error
// boundary exists:
//
//   1. window.matchMedia(...) — the FIRST line of the effect. Not
//      permission-gated the way localStorage is, so a rarer trigger, but a
//      missing or non-callable matchMedia in a locked-down WebView throws a
//      TypeError straight through to app/global-error.tsx.
//   2. deferredPrompt.prompt() — rejects once the browser has consumed the
//      deferred event. Not a boundary case (an unhandled rejection is not a
//      React error), but it reaches Sentry as a spurious app error.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import InstallPrompt from '@/components/pwa/InstallPrompt'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))

const ORIGINAL_MM = Object.getOwnPropertyDescriptor(window, 'matchMedia')

function workingMatchMedia(matches = false) {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), onchange: null, dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
}

/** An iOS Safari UA, so the component takes the static-hint path and renders. */
function beIosSafari() {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
  })
}

beforeEach(() => {
  workingMatchMedia(false)
  localStorage.clear()
})

afterEach(() => {
  cleanup()
  if (ORIGINAL_MM) Object.defineProperty(window, 'matchMedia', ORIGINAL_MM)
  // beIosSafari() defines an OWN property on the navigator instance, which
  // shadows the prototype getter — restoring the prototype would leave the fake
  // UA in place and leak an iOS identity into the next test.
  delete (navigator as unknown as Record<string, unknown>).userAgent
  vi.restoreAllMocks()
})

describe('InstallPrompt in a hostile browser', () => {
  it('does not throw when window.matchMedia is missing entirely', async () => {
    beIosSafari()
    // @ts-expect-error — modelling a WebView that does not implement it.
    delete window.matchMedia
    // a throw while mounting rejects the awaited act and fails the test
    await act(async () => { render(<InstallPrompt />) })
  })

  it('does not throw when window.matchMedia throws', async () => {
    beIosSafari()
    window.matchMedia = (() => {
      throw new TypeError('matchMedia is not available')
    }) as unknown as typeof window.matchMedia
    // a throw while mounting rejects the awaited act and fails the test
    await act(async () => { render(<InstallPrompt />) })
  })

  it('still offers the install hint when matchMedia is missing', async () => {
    // Degrading to "assume not installed" must keep the feature working, not
    // just keep it from crashing — otherwise the guard silently loses the
    // install path on exactly the browsers that need the PWA most.
    beIosSafari()
    // @ts-expect-error — modelling a WebView that does not implement it.
    delete window.matchMedia
    await act(async () => { render(<InstallPrompt />) })
    expect(screen.getByText(/Install Eaglewatch App/i)).toBeInTheDocument()
  })

  it('still hides itself when matchMedia reports standalone', async () => {
    // The guard must not swallow a WORKING matchMedia's answer.
    beIosSafari()
    workingMatchMedia(true)
    const { container } = render(<InstallPrompt />)
    await act(async () => {})
    expect(container.textContent).toBe('')
  })

  it('treats a rejected prompt() as a dismissal instead of an unhandled rejection', async () => {
    const rejections: unknown[] = []
    const onRejection = (e: PromiseRejectionEvent) => { rejections.push(e.reason); e.preventDefault() }
    window.addEventListener('unhandledrejection', onRejection)
    try {
      await act(async () => { render(<InstallPrompt />) })
      const evt = new Event('beforeinstallprompt') as Event & {
        prompt: () => Promise<void>
        userChoice: Promise<{ outcome: string }>
      }
      evt.prompt = () => Promise.reject(new Error('The prompt() method has already been called.'))
      evt.userChoice = Promise.resolve({ outcome: 'dismissed' })
      await act(async () => { window.dispatchEvent(evt) })

      const button = screen.getByRole('button', { name: /install app/i })
      await act(async () => { fireEvent.click(button) })
      await act(async () => { await Promise.resolve() })

      expect(rejections).toEqual([])
    } finally {
      window.removeEventListener('unhandledrejection', onRejection)
    }
  })
})
