/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/dashboard' }))

import { CommandDialog, CommandInput } from '@/components/ui/command'

afterEach(cleanup)

// The palette's × used to sit at the dialog's default top-4 right-4 — below the 48px input row on a phone,
// with the input text free to run under it. It is now pinned to the row, and the row reserves its width.
describe('CommandDialog close button', () => {
  it('is a 48px square pinned top-right of the input row, which reserves that room (pr-12)', () => {
    render(<CommandDialog open onOpenChange={() => {}}><CommandInput /></CommandDialog>)
    const close = screen.getByRole('button', { name: 'Close' })
    const dialog = close.parentElement as HTMLElement
    for (const c of ['[&>[data-slot=dialog-close]]:top-0', '[&>[data-slot=dialog-close]]:right-0', '[&>[data-slot=dialog-close]]:size-12']) {
      expect(dialog.className).toContain(c)
    }
    expect(close.className).toContain('min-h-[44px]') // still a finger-sized target below md
    expect(dialog.querySelector('[data-slot=command]')!.className).toContain('**:data-[slot=command-input-wrapper]:pr-12')
  })

  it('reserves nothing and leaves the default position when the button is off', () => {
    render(<CommandDialog open onOpenChange={() => {}} showCloseButton={false}><CommandInput /></CommandDialog>)
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    expect(document.querySelector('[data-slot=command]')!.className).not.toContain('pr-12')
  })
})
