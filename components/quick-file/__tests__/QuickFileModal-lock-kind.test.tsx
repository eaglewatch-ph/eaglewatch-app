// An admin without Deployment edit may file requests but the server refuses their movements, so a surface can pin the
// modal to one kind (req.lockKind): no Movement⇄Request toggle, in the picker or on a panel, and no way to switch.
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('../MovementPanel', () => ({
  default: ({ toggle, formSwitchLocked }: { toggle: React.ReactNode; formSwitchLocked?: boolean }) => <div>movement-panel[{formSwitchLocked ? 'locked' : 'free'}]{toggle}</div>,
}))
vi.mock('../RequestPanel', () => ({
  default: ({ toggle, userId, banner, formSwitchLocked }: { toggle: React.ReactNode; userId: string; banner?: React.ReactNode; formSwitchLocked?: boolean }) => <div>request-panel[{userId}]{formSwitchLocked ? '[locked]' : ''}{toggle}{banner}<input aria-label="typed" /></div>,
}))
vi.mock('../QuickFileGuardPicker', () => ({
  default: ({ kind }: { kind: string }) => <div>picker-{kind}</div>,
}))
vi.mock('../Doc201FilingCallout', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

import QuickFileModal from '../QuickFileModal'
import type { QuickFileRequestInput } from '../types'

const guard = {
  id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', status: 'on_duty',
  detachment_id: 'd1', position: 'SG',
} as never

function req(over: Partial<QuickFileRequestInput> = {}): QuickFileRequestInput {
  return { kind: 'request', audience: 'admin', scope: { mode: 'admin' }, ...over }
}

describe('QuickFileModal — lockKind', () => {
  it('picker: hides the toggle and keeps the request kind when locked', () => {
    render(<QuickFileModal userId="u1" req={req({ lockKind: true })} onClose={vi.fn()} />)
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByText('picker-request')).toBeTruthy()
  })

  it('panel: hides the toggle and renders the request panel when locked', () => {
    render(<QuickFileModal userId="u1" req={req({ lockKind: true, guard })} onClose={vi.fn()} />)
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.getByText('request-panel[u1]')).toBeTruthy()
    expect(screen.queryByText(/movement-panel/)).toBeNull()
  })

  it('unrestricted: the toggle is shown in the picker and on the panel', () => {
    const { unmount } = render(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    expect(screen.getByRole('tablist')).toBeTruthy()
    unmount()
    render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByRole('tablist')).toBeTruthy()
    expect(screen.getByText('request-panel[u1]')).toBeTruthy()
  })
})

describe('QuickFileModal — signed-in id gate (#1940)', () => {
  it('does not mount a panel (so no uploader) until the signed-in id is known; the picker still works', () => {
    const { unmount } = render(<QuickFileModal req={req()} onClose={vi.fn()} />)
    expect(screen.getByText('picker-request')).toBeTruthy()
    unmount()
    render(<QuickFileModal req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByText('request-panel[u1]')).toBeNull()
    expect(screen.queryByText('movement-panel')).toBeNull()
    expect(screen.getByRole('status').textContent).toMatch(/Confirming your sign-in/)
  })

  it('says the user is signed out (not "Confirming") when no panel is mounted yet and the provider reports a sign-out', () => {
    render(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByText(/request-panel/)).toBeNull()
    const status = screen.getByRole('status').textContent ?? ''
    expect(status).toMatch(/signed out/i)
    expect(status).not.toMatch(/Confirming/)
  })

  it('keeps a mounted panel (and what was typed) when the id is cleared by a sign-out', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    const input = screen.getByLabelText('typed') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'half-typed note' } })
    rerender(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByLabelText('typed')).toBe(input)
    expect((screen.getByLabelText('typed') as HTMLInputElement).value).toBe('half-typed note')
    expect(screen.getByText('request-panel[u1][locked]')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toBe('You are signed out. Sign in again in another tab, then submit.')
  })

  it('shows no signed-out notice while the user is signed in', () => {
    render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('does not carry the old id into a reopened modal after a confirmed sign-out', () => {
    const r = req({ guard })
    const { rerender } = render(<QuickFileModal userId="u1" req={r} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1]')).toBeTruthy()
    rerender(<QuickFileModal userId="u1" req={null} onClose={vi.fn()} />)
    rerender(<QuickFileModal signedOut req={null} onClose={vi.fn()} />)
    rerender(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByText(/request-panel/)).toBeNull()
    expect(screen.getByRole('status').textContent).toMatch(/You are signed out/)
  })

  it('does not mount a new panel under the old id when the guard is re-picked after a sign-out', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1]')).toBeTruthy()
    // back to the picker (no guard), the sign-out is confirmed, then a guard is picked again
    rerender(<QuickFileModal userId="u1" req={req()} onClose={vi.fn()} />)
    expect(screen.getByText('picker-request')).toBeTruthy()
    rerender(<QuickFileModal signedOut req={req()} onClose={vi.fn()} />)
    rerender(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByText(/request-panel/)).toBeNull()
    expect(screen.getByRole('status').textContent).toMatch(/You are signed out/)
  })

  it('after a sign-out the kept panel locks every form switch: the Movement/Request toggle mounts no other panel', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ kind: 'movement', guard })} onClose={vi.fn()} />)
    expect(screen.getByText('movement-panel[free]')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Request' })).toHaveProperty('disabled', false)
    rerender(<QuickFileModal signedOut req={req({ kind: 'movement', guard })} onClose={vi.fn()} />)
    expect(screen.getByText('movement-panel[locked]')).toBeTruthy()
    const tab = screen.getByRole('tab', { name: 'Request' })
    expect(tab).toHaveProperty('disabled', true)
    expect(tab.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(tab)
    expect(screen.queryByText(/request-panel/)).toBeNull()
    expect(screen.getByText('movement-panel[locked]')).toBeTruthy()
  })

  it('tells the request panel it is locked after a sign-out', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.queryByText(/\[locked\]/)).toBeNull()
    rerender(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1][locked]')).toBeTruthy()
  })

  it('a mounted panel keeps the id it was mounted with when another account signs in: locked, different-account notice, typed value kept', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    const input = screen.getByLabelText('typed') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'half-typed note' } })
    rerender(<QuickFileModal userId="u2" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1][locked]')).toBeTruthy()
    expect(screen.getByLabelText('typed')).toBe(input)
    expect(input.value).toBe('half-typed note')
    expect(screen.getByRole('status').textContent).toBe('This phone is now signed in to a different account, so this form can’t be sent and what you type here isn’t saved. Sign back in to the first account to send it, or close this form to start again as the new account.')
  })

  it('the same account signing back in lifts the lock', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    rerender(<QuickFileModal signedOut req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1][locked]')).toBeTruthy()
    rerender(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1]')).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('after closing and reopening, a new panel takes the new account id', () => {
    const { rerender } = render(<QuickFileModal userId="u1" req={req({ guard })} onClose={vi.fn()} />)
    rerender(<QuickFileModal userId="u2" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u1][locked]')).toBeTruthy()
    rerender(<QuickFileModal userId="u2" req={null} onClose={vi.fn()} />)
    rerender(<QuickFileModal userId="u2" req={req({ guard })} onClose={vi.fn()} />)
    expect(screen.getByText('request-panel[u2]')).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
  })
})
