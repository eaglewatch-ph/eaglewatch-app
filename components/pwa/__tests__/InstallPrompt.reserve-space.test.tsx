// The banner is `position: fixed` over the bottom of every page. Without a
// reserved strip, whatever sits at the bottom of the page can never be scrolled
// out from under it — on McDonald's Manpower that was the SA headers, whose
// taps landed on the banner instead. While the banner shows, the body carries
// bottom padding for it; dismissing it gives the space back.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react'
import InstallPrompt from '@/components/pwa/InstallPrompt'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))

function beIosSafari() {
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1',
  })
}

beforeEach(() => {
  localStorage.clear()
  document.body.style.paddingBottom = ''
  // jsdom lays nothing out: pin the banner's top 100px above a 768px viewport.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    { top: 668, bottom: 752, height: 84, left: 16, right: 374, width: 358, x: 16, y: 668, toJSON: () => ({}) } as DOMRect,
  )
})

afterEach(() => {
  cleanup()
  delete (navigator as unknown as Record<string, unknown>).userAgent
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('InstallPrompt reserves the space it covers', () => {
  it('pads the page by the banner strip while it shows', async () => {
    beIosSafari()
    await act(async () => { render(<InstallPrompt />) })
    expect(screen.getByRole('dialog', { name: /install eaglewatch app/i })).toBeInTheDocument()
    // 768 (jsdom innerHeight) - 668 (banner top) + 8px breathing room
    expect(document.body.style.paddingBottom).toBe('108px')
  })

  it('gives the space back when dismissed', async () => {
    vi.useFakeTimers()
    beIosSafari()
    await act(async () => { render(<InstallPrompt />) })
    fireEvent.click(screen.getByRole('button', { name: /dismiss install prompt/i }))
    await act(async () => { vi.advanceTimersByTime(250) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.style.paddingBottom).toBe('')
  })

  it('restores a padding the page already had', async () => {
    vi.useFakeTimers()
    document.body.style.paddingBottom = '12px'
    beIosSafari()
    await act(async () => { render(<InstallPrompt />) })
    expect(document.body.style.paddingBottom).toBe('108px')
    fireEvent.click(screen.getByRole('button', { name: /dismiss install prompt/i }))
    await act(async () => { vi.advanceTimersByTime(250) })
    expect(document.body.style.paddingBottom).toBe('12px')
  })

  it('reserves nothing when the banner is not shown', async () => {
    await act(async () => { render(<InstallPrompt />) }) // jsdom UA: not iOS, no beforeinstallprompt
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.style.paddingBottom).toBe('')
  })
})
