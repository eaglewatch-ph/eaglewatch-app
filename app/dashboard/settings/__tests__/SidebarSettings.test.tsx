// app/dashboard/settings/__tests__/SidebarSettings.test.tsx
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const st = vi.hoisted(() => ({ savedLabels: ['Clients', 'Training'] as string[], persist: true }))
const reset = vi.hoisted(() => vi.fn(async () => ({ ok: true as const }) as { ok?: true; error?: string }))
vi.mock('@/components/nav/NavGroupMemory', () => ({
  useNavGroupState: () => ({ ...st, canCollapse: true, groupCount: 3 }),
  useNavGroupMemory: () => ({ reset }),
}))
vi.mock('../FavouritePagesList', () => ({ default: () => null }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
import SidebarSettings from '../SidebarSettings'
afterEach(() => { cleanup(); st.savedLabels = ['Clients', 'Training']; st.persist = true; reset.mockClear(); toast.success.mockClear(); toast.error.mockClear() })

describe('SidebarSettings', () => {
  it('lists the groups you keep open', () => {
    render(<SidebarSettings />)
    expect(screen.getByRole('heading', { name: 'Sidebar' })).toBeTruthy()
    expect(screen.getByText('Groups you keep open')).toBeTruthy()
    expect(screen.getByText('Clients')).toBeTruthy()
    expect(screen.getByText('Training')).toBeTruthy()
  })
  it('explains the empty state', () => {
    st.savedLabels = []
    render(<SidebarSettings />)
    expect(screen.getByText("None — only the group for the page you're on opens.")).toBeTruthy()
  })
  it('Reset sidebar calls reset and confirms with a fixed-id toast (spec §2)', async () => {
    render(<SidebarSettings />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) })
    expect(reset).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Sidebar reset.', { id: 'sidebar-reset' })
  })
  it('toasts the error when reset fails', async () => {
    reset.mockResolvedValueOnce({ error: 'Could not reset the sidebar' })
    render(<SidebarSettings />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) })
    expect(toast.error).toHaveBeenCalledWith('Could not reset the sidebar', { id: 'sidebar-reset' })
  })
  it('Reset is enabled for a person who can save', () => {
    render(<SidebarSettings />)
    expect((screen.getByRole('button', { name: 'Reset sidebar' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText('Not available while viewing as someone else.')).toBeNull()
  })
  it('falls back to the generic failure message when the result carries neither ok nor error', async () => {
    reset.mockResolvedValueOnce({})
    render(<SidebarSettings />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) })
    expect(toast.error).toHaveBeenCalledWith('Could not reset the sidebar', { id: 'sidebar-reset' })
    expect(toast.success).not.toHaveBeenCalled()
  })
  it('shows Resetting… and disables the button while the reset is in flight', async () => {
    let release!: () => void
    reset.mockImplementationOnce(() => new Promise((r) => { release = () => r({ ok: true as const }) }))
    render(<SidebarSettings />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) })
    const busy = screen.getByRole('button', { name: 'Resetting…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    await act(async () => { release() })
    expect((screen.getByRole('button', { name: 'Reset sidebar' }) as HTMLButtonElement).disabled).toBe(false)
  })
  it('is disabled with a note while viewing as someone else', () => {
    st.persist = false
    render(<SidebarSettings />)
    expect((screen.getByRole('button', { name: 'Reset sidebar' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('Not available while viewing as someone else.')).toBeTruthy()
  })
})
