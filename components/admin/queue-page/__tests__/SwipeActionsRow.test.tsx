import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { SwipeActionsRow, SwipeRowProvider } from '@/components/admin/queue-page/SwipeActionsRow'
import type { SwipeAction } from '@/components/admin/queue-page/types'

// jsdom defaults matchMedia to undefined and reports no touch. Provide a
// controllable matchMedia + force touch capability so the gesture layer mounts.
function setMatchMedia(reducedMotion: boolean, coarse = true) {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({
    matches: q.includes('prefers-reduced-motion') ? reducedMotion : q.includes('coarse') ? coarse : false,
    media: q, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), onchange: null, dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia
  // 'ontouchstart' in window gate
  ;(window as unknown as Record<string, unknown>).ontouchstart = null
}

const ACTIONS: SwipeAction[] = [
  { id: 'ack', label: 'Acknowledge', tone: 'primary', to: 'acknowledged' },
  { id: 'flag', label: 'Flag', tone: 'warning', to: 'flagged', needsReason: true },
]

function renderRow(props: Partial<React.ComponentProps<typeof SwipeActionsRow>> = {}) {
  const onAction = vi.fn()
  render(
    <SwipeRowProvider>
      <SwipeActionsRow rowId="r1" actions={ACTIONS} onAction={onAction} {...props}>
        <div data-testid="card">card body</div>
      </SwipeActionsRow>
    </SwipeRowProvider>,
  )
  return { onAction }
}

beforeEach(() => { setMatchMedia(false); localStorage.clear() })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('SwipeActionsRow', () => {
  it('renders the card body and the reveal buttons after mount', () => {
    renderRow()
    expect(screen.getByTestId('card')).toBeInTheDocument()
    // Buttons are in the DOM but aria-hidden when not open (correct a11y for swipe reveal).
    // Use hidden:true to confirm they are physically present and rendered.
    expect(screen.getByRole('button', { name: 'Acknowledge', hidden: true })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Flag', hidden: true })).toBeInTheDocument()
  })

  it('tapping a revealed button calls onAction with that action', () => {
    const { onAction } = renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge', hidden: true }))
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'ack', to: 'acknowledged' }))
  })

  it('does not throw when navigator.vibrate is absent (no-vibrate fallback)', () => {
    const original = (navigator as unknown as Record<string, unknown>).vibrate
    delete (navigator as unknown as Record<string, unknown>).vibrate
    const { onAction } = renderRow()
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'Flag', hidden: true }))).not.toThrow()
    expect(onAction).toHaveBeenCalledTimes(1)
    if (original) (navigator as unknown as Record<string, unknown>).vibrate = original
  })

  it('calls navigator.vibrate(10) on commit when motion is allowed', () => {
    const vibrate = vi.fn()
    ;(navigator as unknown as Record<string, unknown>).vibrate = vibrate
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge', hidden: true }))
    expect(vibrate).toHaveBeenCalledWith(10)
    delete (navigator as unknown as Record<string, unknown>).vibrate
  })

  it('does NOT vibrate under prefers-reduced-motion', () => {
    setMatchMedia(true)
    const vibrate = vi.fn()
    ;(navigator as unknown as Record<string, unknown>).vibrate = vibrate
    renderRow()
    fireEvent.click(screen.getByRole('button', { name: 'Acknowledge', hidden: true }))
    expect(vibrate).not.toHaveBeenCalled()
    delete (navigator as unknown as Record<string, unknown>).vibrate
  })

  it('renders no reveal buttons when actions is empty (passthrough)', () => {
    const onAction = vi.fn()
    render(
      <SwipeRowProvider>
        <SwipeActionsRow rowId="r1" actions={[]} onAction={onAction}>
          <div data-testid="card">card</div>
        </SwipeActionsRow>
      </SwipeRowProvider>,
    )
    expect(screen.getByTestId('card')).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('only grants the first-use peek hint once across rows', () => {
    renderRow({ isFirst: true })
    expect(localStorage.getItem('ew-swipe-hint-seen')).toBe('1')
    cleanup()
    renderRow({ isFirst: true })
    expect(localStorage.getItem('ew-swipe-hint-seen')).toBe('1')
  })
})
