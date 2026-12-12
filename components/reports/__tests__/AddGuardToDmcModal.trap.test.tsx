import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('@/lib/dmc-add-guard', () => ({ addGuardToDmc: vi.fn(), addFreeTextGuardToDmc: vi.fn() }))
vi.mock('@/lib/dmc/lookup-out-guards', () => ({ lookupUnaddableGuards: vi.fn(async () => []) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import AddGuardToDmcModal from '../AddGuardToDmcModal'

// jsdom has no layout: offsetParent is always null, which use-focus-trap's
// visibility filter reads as "hidden". Stub it, as the other focus-trap tests do.
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterEach(() => {
  cleanup()
  if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
})

describe('AddGuardToDmcModal Tab trap (#1470)', () => {
  it('Tab on the last control wraps to the first; Shift+Tab on the first wraps to the last', () => {
    render(
      <AddGuardToDmcModal
        detachmentId="d1" detachmentName="Test Site" periodStart="2026-10-01" periodEnd="2026-10-15"
        clientGuardPool={[]} existingGuardIds={[]} onClose={vi.fn()} onChanged={vi.fn()}
      />,
    )
    const dialog = screen.getByRole('dialog')
    const all = Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'))
    expect(all.length).toBeGreaterThan(1)
    const first = all[0]
    const last = all[all.length - 1]

    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })
})

describe('AddGuardToDmcModal focus return', () => {
  it('returns focus to the opener on close even though the search input autoFocuses', () => {
    render(<button type="button">Add guard</button>)
    const opener = screen.getByRole('button', { name: 'Add guard' })
    opener.focus()
    expect(opener).toHaveFocus()

    const { unmount } = render(
      <AddGuardToDmcModal
        detachmentId="d1" detachmentName="Test Site" periodStart="2026-10-01" periodEnd="2026-10-15"
        clientGuardPool={[]} existingGuardIds={[]} onClose={vi.fn()} onChanged={vi.fn()}
      />,
    )
    // React's autoFocus moved focus into the dialog before the trap's effect ran.
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement)

    unmount()
    expect(opener).toHaveFocus()
  })
})
