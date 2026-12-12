/**
 * @vitest-environment jsdom
 */
// Real sonner (no toast mock): a toast updated under an existing id MERGES the new options over the old, so an update
// that omits `action` would keep the first reset's Undo button and its stale snapshot (Codex R1-B1).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Toaster, toast } from 'sonner'

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))
const save = vi.fn(async (_g: string[]) => ({ ok: true as const }))
const reset = vi.fn(async (_o: string) => ({ ok: true }) as { ok?: true; error?: string })
vi.mock('@/lib/settings/nav-open-groups-actions', () => ({
  saveNavOpenGroups: (_o: string, g: string[]) => save(g),
  resetNavOpenGroups: (o: string) => reset(o),
}))
vi.mock('../FavouritePagesList', () => ({ default: () => null }))
import NavGroupMemory from '@/components/nav/NavGroupMemory'
import SidebarSettings from '../SidebarSettings'

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as never
})
// sonner's toast store is module-global: wait for the dismissed toast to leave the DOM before the next test reuses its id.
afterEach(async () => {
  toast.dismiss()
  await waitFor(() => expect(document.querySelectorAll('[data-sonner-toast]')).toHaveLength(0), { timeout: 3000 })
  cleanup(); reset.mockClear(); save.mockClear(); reset.mockResolvedValue({ ok: true })
})
// A dismissed toast leaves the store through a 200 ms timer (sonner's TIME_BEFORE_UNMOUNT). One still pending when the
// file ends fires after jsdom is torn down ("window is not defined", an unhandled error with every test passing, #1489).
// Node runs timers in expiry order, so a longer wait started now always outlasts it.
afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300))
})

const GROUPS = [{ label: 'Clients', paths: ['/dashboard/admin/clients'] }, { label: 'Training', paths: ['/dashboard/training'] }]
function ui(initial: string[], persist = true) {
  return (
    <NavGroupMemory initial={initial} persist={persist} ownerId="u1" visibleGroups={GROUPS}>
      <SidebarSettings />
      <Toaster />
    </NavGroupMemory>
  )
}
const clickReset = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reset sidebar' })) }) }
const undoButtons = () => screen.queryAllByRole('button', { name: 'Undo' })

describe('sidebar-reset toast keeps no stale Undo', () => {
  it('first reset offers Undo (real sonner renders the action)', async () => {
    render(ui(['Clients']))
    await clickReset()
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
  })

  it('a second reset with nothing saved replaces the toast with one that has NO Undo', async () => {
    render(ui(['Clients']))
    await clickReset()
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
    await clickReset() // saved set is now empty → nothing to undo
    await waitFor(() => expect(undoButtons()).toHaveLength(0))
    expect(screen.getAllByText('Sidebar reset.')).toHaveLength(1)
  })

  it('an error update after an Undo toast shows no Undo', async () => {
    render(ui(['Clients']))
    await clickReset()
    expect(await screen.findByRole('button', { name: 'Undo' })).toBeTruthy()
    reset.mockResolvedValueOnce({ error: 'Could not reset the sidebar' })
    await clickReset()
    expect(await screen.findByText('Could not reset the sidebar')).toBeTruthy()
    await waitFor(() => expect(undoButtons()).toHaveLength(0))
  })

  it('after Undo succeeds the confirmation has no Undo either', async () => {
    render(ui(['Clients']))
    await clickReset()
    await screen.findByRole('button', { name: 'Undo' })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })) })
    expect(await screen.findByText('Sidebar restored.')).toBeTruthy()
    await waitFor(() => expect(undoButtons()).toHaveLength(0))
  })
})
