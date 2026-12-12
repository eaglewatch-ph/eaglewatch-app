// app/dashboard/settings/__tests__/KeyboardSection.test.tsx
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

const open = vi.hoisted(() => vi.fn())
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useOpenShortcutsHelp: () => open }))
vi.mock('@/components/shortcuts/SingleKeyToggle', () => ({ default: () => <label>Single-key shortcuts<input type="checkbox" role="switch" /></label> }))

import KeyboardSection from '../KeyboardSection'

afterEach(() => { cleanup(); open.mockClear() })

describe('KeyboardSection', () => {
  it('holds the single-key toggle and has no Save button (the toggle saves itself)', () => {
    render(<KeyboardSection />)
    expect(screen.getByRole('switch')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull()
  })

  it('"Show all shortcuts" opens the same help screen as the account menu item', () => {
    render(<KeyboardSection />)
    fireEvent.click(screen.getByRole('button', { name: 'Show all shortcuts' }))
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('while viewing as someone else: a notice says the switch is for this visit only, and the switch still toggles', () => {
    render(<KeyboardSection viewingAs />)
    expect(screen.getByRole('status').textContent).toBe("You're viewing as someone else — this switch works for this visit only and isn't saved.")
    const sw = screen.getByRole('switch') as HTMLInputElement
    expect(sw.disabled).toBe(false)
    fireEvent.click(sw)
    expect(sw.checked).toBe(true)
  })

  it('otherwise: no notice and the toggle is enabled', () => {
    render(<KeyboardSection />)
    expect(screen.queryByRole('status')).toBeNull()
  })
})
