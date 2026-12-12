// @vitest-environment jsdom
// Held list: the live-choice dropdown is pre-selected to the AI suggestion and a bulk confirm sends exactly those picks.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const confirmHeldTypes = vi.hoisted(() => vi.fn(async () => ({ ok: true as const, data: { confirmed: 1, stale: 0 } })))
const saveHeldStores = vi.hoisted(() => vi.fn(async (items: Array<{ uirId: string }>) => ({
  ok: true as const, data: { saved: items.length, stale: 0, refused: 0, savedIds: items.map((i) => i.uirId), staleIds: [] as string[] },
})))
vi.mock('../actions', () => ({ confirmHeldTypes, sendWithoutTidy: vi.fn(), saveHeldStores }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/ConfirmActionDialog', () => ({
  default: (p: { open: boolean; confirmLabel: string; onConfirm: () => void }) =>
    p.open ? <button onClick={p.onConfirm}>{p.confirmLabel}</button> : null,
}))

import HeldClient, { type HeldRow } from '../held/HeldClient'

const groups = [{ colour: 'orange', choices: ['Fake Bill Detector ', 'Robbery'] }]
const row = (id: string, over: Partial<HeldRow> = {}): HeldRow => ({
  uirId: id, uirRef: `UIR-${id}`, storeName: 'Store A', detachmentName: null, incidentDate: '2026-11-10T02:00:00Z',
  ourColour: 'orange', ourType: 'Counterfeit', holdReasons: ['held_type'], suggestedType: null, ...over,
})

describe('HeldClient', () => {
  it('pre-selects the AI suggestion and confirms the live choice text', async () => {
    render(<HeldClient rows={[row('a', { suggestedType: 'Fake Bill Detector ' }), row('b')]} groups={groups} isAdmin={false} canConfirm canEdit />)
    const selA = screen.getByLabelText('McDo type for UIR-a') as HTMLSelectElement
    expect(selA.value).toBe('Fake Bill Detector ')
    expect((screen.getByLabelText('McDo type for UIR-b') as HTMLSelectElement).value).toBe('')
    expect((screen.getByLabelText('Select UIR-b') as HTMLInputElement).disabled).toBe(true)   // nothing chosen yet

    fireEvent.click(screen.getByLabelText('Select UIR-a'))
    fireEvent.click(screen.getByRole('button', { name: /Confirm 1 type/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm types' }))
    await waitFor(() => expect(confirmHeldTypes).toHaveBeenCalledWith([{ uirId: 'a', mcdoType: 'Fake Bill Detector ' }]))
  })

  it('a tick made against one AI suggestion is dropped when a revalidation changes it (never confirms a type nobody looked at)', () => {
    // failure caught: ticking suggestion A, a revalidation swaps it for B, and "Confirm" sends B to McDo; or a ticked row that lost held_type still counts
    const { rerender } = render(<HeldClient rows={[row('a', { suggestedType: 'Robbery' }), row('b', { suggestedType: 'Robbery' })]} groups={groups} isAdmin={false} canConfirm canEdit />)
    fireEvent.click(screen.getByLabelText('Select UIR-a'))
    fireEvent.click(screen.getByLabelText('Select UIR-b'))
    expect(screen.getByRole('button', { name: /Confirm 2 types/ })).toBeTruthy()
    rerender(<HeldClient rows={[row('a', { suggestedType: 'Fake Bill Detector ' }), row('b', { holdReasons: ['ai_failed'], suggestedType: null })]} groups={groups} isAdmin={false} canConfirm canEdit />)
    expect((screen.getByLabelText('Select UIR-a') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByRole('button', { name: /Confirm 0 types/ })).toBeTruthy()
    // failure caught: the dropped tick lingered hidden, so a later revalidation back to the ticked type re-ticked the rows and Confirm sent them without a fresh tick
    rerender(<HeldClient rows={[row('a', { suggestedType: 'Robbery' }), row('b', { suggestedType: 'Robbery' })]} groups={groups} isAdmin={false} canConfirm canEdit />)
    expect((screen.getByLabelText('Select UIR-a') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText('Select UIR-b') as HTMLInputElement).checked).toBe(false)
    expect(screen.getByRole('button', { name: /Confirm 0 types/ })).toBeTruthy()
  })

  it('offers "Send without tidy-up" to admins on ai_failed-only rows, never to others', () => {
    const r = row('c', { holdReasons: ['ai_failed'] })
    const { unmount } = render(<HeldClient rows={[r]} groups={groups} isAdmin canConfirm canEdit />)
    expect(screen.getByText(/Send without tidy-up/)).toBeTruthy()
    unmount()
    render(<HeldClient rows={[r]} groups={groups} isAdmin={false} canConfirm canEdit />)
    expect(screen.queryByText(/Send without tidy-up/)).toBeNull()
  })

  it('read-only viewer: every control that writes is disabled (confirm, ticks, type picker, send without tidy-up)', () => {
    render(<HeldClient rows={[row('a', { suggestedType: 'Robbery' }), row('c', { holdReasons: ['ai_failed'] })]} groups={groups} isAdmin canConfirm canEdit={false} />)
    expect((screen.getByLabelText('Select UIR-a') as HTMLInputElement).disabled).toBe(true)   // a suggestion is pre-selected, so only canEdit blocks it
    expect((screen.getByLabelText('McDo type for UIR-a') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Confirm 0 types/ }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Send without tidy-up/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  // Roving posts: "Store not picked" rows carry a per-row store picker and their own batch save.
  const options = [{ id: 'st-1', code: '0101', name: 'Alpha' }, { id: 'st-2', code: '0102', name: 'Beta' }]
  const rovingRow = (id: string, over: Partial<HeldRow> = {}): HeldRow => row(id, {
    holdReasons: ['no_roving_pick'], roving: { options, picked: null, stored: null }, ...over,
  })

  it('a read-only admin sees the store picker, the tick and the save button disabled', () => {
    // failure caught: a read-only classification re-pointing reports from the Held tab (the action would also throw)
    render(<HeldClient rows={[rovingRow('r1')]} groups={groups} isAdmin canConfirm canEdit={false} />)
    expect((screen.getByLabelText('Store for UIR-r1') as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByLabelText('Select UIR-r1') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Save stores \(0\)/ }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('Save stores sends only the checked rows that have a chosen store, with the stored value as expected', async () => {
    // failure caught: an unticked or store-less row being saved, or the compare-and-set value lost (a removed-store pick can never be re-picked)
    saveHeldStores.mockClear()
    render(<HeldClient rows={[
      rovingRow('r1'),
      rovingRow('r2', { roving: { options, picked: null, stored: 'st-gone' } }),
      rovingRow('r3'),
    ]} groups={groups} isAdmin canConfirm canEdit />)
    expect((screen.getByLabelText('Select UIR-r1') as HTMLInputElement).disabled).toBe(true)   // nothing chosen yet
    fireEvent.change(screen.getByLabelText('Store for UIR-r1'), { target: { value: 'st-2' } })
    fireEvent.change(screen.getByLabelText('Store for UIR-r2'), { target: { value: 'st-1' } })
    fireEvent.click(screen.getByLabelText('Select UIR-r1'))
    fireEvent.click(screen.getByLabelText('Select UIR-r2'))
    fireEvent.click(screen.getByRole('button', { name: /Save stores \(2\)/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save stores' }))
    await waitFor(() => expect(saveHeldStores).toHaveBeenCalledWith([
      { uirId: 'r1', expected: null, storeId: 'st-2' },
      { uirId: 'r2', expected: 'st-gone', storeId: 'st-1' },
    ]))
    await waitFor(() => expect(screen.queryByLabelText('Store for UIR-r1')).toBeNull())   // saved rows leave the list
    expect(screen.getByLabelText('Store for UIR-r3')).toBeTruthy()
  })

  it('rows that move onto the page after a save are shown (the list follows the server rows, not a copy of the first page)', async () => {
    // failure caught: saving a full page leaves report 51 as the only server row, but the local copy is empty and says "Nothing is held" above a pager that still counts it
    saveHeldStores.mockClear()
    const { rerender } = render(<HeldClient rows={[rovingRow('r1')]} groups={groups} isAdmin canConfirm canEdit />)
    fireEvent.change(screen.getByLabelText('Store for UIR-r1'), { target: { value: 'st-1' } })
    fireEvent.click(screen.getByLabelText('Select UIR-r1'))
    fireEvent.click(screen.getByRole('button', { name: /Save stores \(1\)/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save stores' }))
    await waitFor(() => expect(screen.getByText('Nothing is held.')).toBeTruthy())
    rerender(<HeldClient rows={[rovingRow('r2')]} groups={groups} isAdmin canConfirm canEdit />)   // the revalidated page
    expect(screen.getByLabelText('Store for UIR-r2')).toBeTruthy()
    expect(screen.queryByText('Nothing is held.')).toBeNull()
  })

  it('a roving row with an empty list shows the ask-an-admin note (link for admins only)', () => {
    // failure caught: an SA facing an empty dropdown with no hint why
    const empty = rovingRow('r1', { roving: { options: [], picked: null, stored: null } })
    const { unmount } = render(<HeldClient rows={[empty]} groups={groups} isAdmin={false} canConfirm canEdit />)
    expect(screen.getByText(/No stores on this post.s list yet/)).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Reconcile/ })).toBeNull()
    expect(screen.queryByLabelText('Store for UIR-r1')).toBeNull()
    unmount()
    render(<HeldClient rows={[empty]} groups={groups} isAdmin canConfirm canEdit />)
    expect(screen.getByRole('link', { name: /Reconcile/ })).toBeTruthy()
  })
})
