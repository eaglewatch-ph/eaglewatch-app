import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const st = vi.hoisted(() => ({ savedLabels: ['Clients'] as string[], persist: true }))
const mem = vi.hoisted(() => ({
  previous: ['Clients', 'Hidden group'] as string[] | undefined,
  reset: vi.fn(),
  restore: vi.fn(async (_l: string[]) => ({ ok: true as const }) as { ok?: true; error?: string }),
}))
vi.mock('@/components/nav/NavGroupMemory', () => ({
  useNavGroupState: () => ({ ...st, canCollapse: true, groupCount: 3 }),
  useNavGroupMemory: () => ({ reset: mem.reset, restore: mem.restore }),
}))
vi.mock('../FavouritePagesList', () => ({ default: () => null }))
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
import SidebarSettings from '../SidebarSettings'

afterEach(() => {
  cleanup(); st.savedLabels = ['Clients']; st.persist = true
  mem.previous = ['Clients', 'Hidden group']
  mem.reset.mockReset(); mem.restore.mockReset(); mem.restore.mockResolvedValue({ ok: true })
  toast.success.mockClear(); toast.error.mockClear()
})
// A reset that, like the provider's, reports the set it wiped (when there was one) through the callback.
const setup = () => mem.reset.mockImplementation(async (onPrevious?: (p: string[]) => void) => { if (mem.previous) onPrevious?.(mem.previous); return { ok: true } })
const click = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) }) }
const undoAction = () => (toast.success.mock.calls[0][1] as { action: { label: string; onClick: () => void } }).action

describe('SidebarSettings — Undo on Reset sidebar', () => {
  it('offers a 10 s Undo toast under the fixed id when something was saved', async () => {
    setup(); render(<SidebarSettings />); await click()
    expect(toast.success).toHaveBeenCalledWith('Sidebar reset.', {
      id: 'sidebar-reset', duration: 10_000, action: { label: 'Undo', onClick: expect.any(Function) },
    })
  })

  it('Undo restores the FULL previous set (not the visible-filtered list) and confirms', async () => {
    setup(); render(<SidebarSettings />); await click()
    await act(async () => { undoAction().onClick() })
    expect(mem.restore).toHaveBeenCalledTimes(1)
    expect(mem.restore).toHaveBeenCalledWith(['Clients', 'Hidden group'])
    expect(toast.success).toHaveBeenLastCalledWith('Sidebar restored.', { id: 'sidebar-reset' })
  })

  it('a failed restore toasts an error under the same fixed id', async () => {
    setup(); mem.restore.mockResolvedValueOnce({ error: 'Could not restore the sidebar' })
    render(<SidebarSettings />); await click()
    await act(async () => { undoAction().onClick() })
    expect(toast.error).toHaveBeenCalledWith('Could not restore the sidebar', { id: 'sidebar-reset' })
  })

  it('no Undo action when nothing was saved before the reset', async () => {
    setup(); mem.previous = undefined
    render(<SidebarSettings />); await click()
    expect(toast.success).toHaveBeenCalledWith('Sidebar reset.', { id: 'sidebar-reset' })
  })

  it('no Undo toast when the reset fails', async () => {
    mem.reset.mockResolvedValueOnce({ error: 'Could not reset the sidebar' })
    render(<SidebarSettings />); await click()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Could not reset the sidebar', { id: 'sidebar-reset' })
  })

  it('Undo is a no-op once viewing as someone else has started (nothing written)', async () => {
    setup(); const { rerender } = render(<SidebarSettings />); await click()
    const { onClick } = undoAction()
    st.persist = false
    rerender(<SidebarSettings />)
    await act(async () => { onClick() })
    expect(mem.restore).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('Not available while viewing as someone else.', { id: 'sidebar-reset' })
  })

  it('says the sidebar settings apply at once, naming the Display form\'s Save button', () => {
    render(<SidebarSettings />)
    expect(screen.getByText('Changes here apply right away — no need to press Save display settings.')).toBeTruthy()
  })
})
