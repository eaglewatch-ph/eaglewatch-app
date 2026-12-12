// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import AppWindowPrintTip from '../AppWindowPrintTip'

type Listener = (e: { matches: boolean }) => void

function mockMatchMedia(matches: boolean) {
  const listeners = new Set<Listener>()
  const addEventListener = vi.fn((_: string, l: Listener) => listeners.add(l))
  const removeEventListener = vi.fn((_: string, l: Listener) => listeners.delete(l))
  const matchMedia = vi.fn((q: string) => ({
    matches, media: q, onchange: null, addEventListener, removeEventListener,
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }))
  window.matchMedia = matchMedia as unknown as typeof window.matchMedia
  return { matchMedia, addEventListener, removeEventListener, fire: (m: boolean) => listeners.forEach((l) => l({ matches: m })) }
}

afterEach(() => {
  cleanup()
  // @ts-expect-error restore jsdom default (no matchMedia)
  delete window.matchMedia
})

describe('AppWindowPrintTip', () => {
  it('shows the tip in the installed app window (display-mode: standalone)', () => {
    const m = mockMatchMedia(true)
    render(<AppWindowPrintTip />)
    expect(m.matchMedia).toHaveBeenCalledWith('(display-mode: standalone)')
    const tip = screen.getByTestId('app-window-print-tip')
    expect(tip.textContent).toContain('"Open supported links"')
    expect(tip.className).toContain('print:hidden')
  })

  it('renders nothing in a normal browser tab', () => {
    mockMatchMedia(false)
    render(<AppWindowPrintTip />)
    expect(screen.queryByTestId('app-window-print-tip')).toBeNull()
  })

  it('appears when the display mode changes to standalone', async () => {
    const m = mockMatchMedia(false)
    render(<AppWindowPrintTip />)
    expect(screen.queryByTestId('app-window-print-tip')).toBeNull()
    await act(async () => m.fire(true))
    expect(screen.getByTestId('app-window-print-tip')).toBeTruthy()
    await act(async () => m.fire(false))
    expect(screen.queryByTestId('app-window-print-tip')).toBeNull()
  })

  it('renders nothing when matchMedia is unavailable', () => {
    expect(window.matchMedia).toBeUndefined()
    const { container } = render(<AppWindowPrintTip />)
    expect(container.innerHTML).toBe('')
  })

  it('removes the change listener on unmount', () => {
    const m = mockMatchMedia(true)
    const { unmount } = render(<AppWindowPrintTip />)
    expect(m.addEventListener).toHaveBeenCalledWith('change', expect.any(Function))
    unmount()
    expect(m.removeEventListener).toHaveBeenCalledWith('change', m.addEventListener.mock.calls[0][1])
  })

  it('merges a custom className', () => {
    mockMatchMedia(true)
    render(<AppWindowPrintTip className="ml-2" />)
    expect(screen.getByTestId('app-window-print-tip').className).toContain('ml-2')
  })
})
