// The store edit form tells the editor where the guard counts come from (CLAUDE.md invariant #3): the saved detachment's
// permanent IDOF, else the counts saved on that detachment. Never the form's own boxes. New-store callers pass nothing: no note.
// Also: a save that returns an error keeps what the person typed and picked, and the form posts the values it was opened with.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/x' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('../../store-types/actions', () => ({
  createStoreTypeInline: vi.fn(), renameStoreTypeInline: vi.fn(), deleteStoreTypeInline: vi.fn(),
  undoStoreTypeChange: vi.fn(), fetchStoreTypeChanges: vi.fn(), fetchStoreTypeOptions: vi.fn(),
}))
vi.mock('@/lib/detachment-search', () => ({
  searchDetachments: vi.fn(async () => [
    { id: 'd1', name: 'North Gate', city: null, area: null, client_name: null, status: 'operational' },
    { id: 'd2', name: 'South Gate', city: null, area: null, client_name: null, status: 'operational' },
  ]),
  getDetachmentById: vi.fn(async () => null),
}))
vi.mock('@/components/master-lists/WeeklyScheduleGrid', () => ({ default: () => null }))

import StoreForm from '../StoreForm'
import { toast } from 'sonner'
import { fetchStoreTypeOptions, renameStoreTypeInline, undoStoreTypeChange } from '../../store-types/actions'

afterEach(cleanup)

const renderForm = (props: Partial<React.ComponentProps<typeof StoreForm>>) =>
  render(
    <StoreForm
      action={async () => ({})} clients={[]} storeTypes={[]} batches={[]}
      defaultValues={{ ds_count: 1, ns_count: 1, detachment_id: 'd1' }} {...props}
    />,
  )

const detachmentLink = () => screen.getByRole('link', { name: 'Open the detachment' }).getAttribute('href')

async function pickDetachment(name: RegExp) {
  fireEvent.change(screen.getByPlaceholderText('Search detachment by name…'), { target: { value: 'Gate' } })
  fireEvent.click(await screen.findByRole('button', { name }))
}

describe('StoreForm IDOF note', () => {
  it("covered store: shows the IDOF counts, says they do not come from the boxes, and links to the detachment", () => {
    renderForm({ idofToday: { ds: 0, ns: 1, covers: true } })
    expect(screen.getByText("IDOF today: 0 DS / 1 NS. The guard counts come from the detachment's permanent IDOF, not from the boxes above.")).toBeTruthy()
    expect(detachmentLink()).toBe('/dashboard/admin/clients/detachments/d1')
  })
  it('store with no permanent IDOF: names the counts saved on the detachment, not the boxes, and links to it', () => {
    renderForm({ idofToday: { ds: 0, ns: 0, covers: false } })
    expect(screen.getByText("No permanent IDOF: the guard counts come from the counts saved on the detachment (plus any live temporary augmentation or reduction), not from the boxes above.")).toBeTruthy()
    expect(detachmentLink()).toBe('/dashboard/admin/clients/detachments/d1')
  })
  it('no idofToday (new store): no note', () => {
    renderForm({})
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
  })
  // The figures belong to the saved detachment: they stayed on screen after another one was picked, or none.
  it('hides the note while the picker holds another detachment or none, and brings it back for the saved one', async () => {
    renderForm({ idofToday: { ds: 0, ns: 1, covers: true } })
    expect(screen.getByTestId('idof-count-note')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
    await pickDetachment(/South Gate/)
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
    await pickDetachment(/North Gate/)
    expect(screen.getByTestId('idof-count-note')).toBeTruthy()
  })
})

describe('StoreForm after a returned error', () => {
  // React resets a <form action> once the action settles, so the typed fields fell back to the saved (or empty) values.
  it('shows the error and keeps the typed fields and the picked client, store type and detachment', async () => {
    const action = vi.fn(async (_prev: { error?: string }, _fd: FormData) => ({ error: 'Could not save the store.' }))
    const { container } = render(
      <StoreForm
        action={action} clients={[{ id: 'c1', name: 'Acme Test Co' }]} storeTypes={[{ id: 'st1', label: 'Drive-Thru' }]}
        batches={[{ id: 'b1', batch_number: 1 }]}
      />,
    )
    const name = screen.getByRole('textbox', { name: /^Name/ })
    fireEvent.change(name, { target: { value: 'Typed name' } })
    fireEvent.change(screen.getByRole('textbox', { name: /^Area/ }), { target: { value: 'Typed area' } })
    fireEvent.change(screen.getByLabelText('Batch'), { target: { value: 'b1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Client' }))
    fireEvent.click(screen.getByRole('option', { name: 'Acme Test Co' }))
    fireEvent.click(screen.getByRole('button', { name: 'Store Type' }))
    fireEvent.click(screen.getByRole('option', { name: /Drive-Thru/ }))
    fireEvent.change(screen.getByPlaceholderText('Search detachment by name…'), { target: { value: 'North' } })
    fireEvent.click(await screen.findByRole('button', { name: /North Gate/ }))

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save store' })) })

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the store.')
    expect(name).toHaveValue('Typed name')
    const sent = action.mock.calls[0][1]
    const kept = new FormData(container.querySelector('form')!)
    for (const field of ['name', 'area', 'batch_id', 'client_id', 'store_type_id', 'detachment_id']) {
      expect(kept.get(field), field).toBe(sent.get(field))
    }
    expect([sent.get('client_id'), sent.get('store_type_id'), sent.get('detachment_id')]).toEqual(['c1', 'st1', 'd1'])
  })
})

describe('StoreForm opened values', () => {
  // A picker action re-renders the page with the row as it is now. The boxes keep their old values, so the posted `opened`
  // must too: otherwise another person's change looks like it was on screen all along and the save writes over it.
  it('keeps the values it was opened with when the page hands it newer ones', async () => {
    const action = vi.fn(async (_prev: { error?: string }, _fd: FormData) => ({}))
    const form = (area: string) => (
      <StoreForm action={action} clients={[]} storeTypes={[]} batches={[]} storeId="s1"
        defaultValues={{ name: 'Store', area, ds_count: 1 }} />
    )
    const { rerender } = render(form('North'))
    rerender(form('South'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save store' })) })
    expect(JSON.parse(String(action.mock.calls[0][1].get('opened')))).toEqual({ name: 'Store', area: 'North', ds_count: 1 })
  })
})

// A merge in the form's own picker moves the store's row under the form. The posted `opened` kept the old type, so
// updateStore read the user's own change as someone else's and refused every save of a third type.
describe('StoreForm opened store type after a merge in its picker', () => {
  const types = [{ id: 'a', label: 'Mall' }, { id: 'b', label: 'Drive-Thru' }, { id: 'c', label: 'Kiosk' }, { id: 'd', label: 'Food Court' }]
  const saved = { name: 'Store', area: 'North', store_type_id: 'a' }
  const action = vi.fn(async (_prev: { error?: string }, _fd: FormData) => ({}))
  const form = () => render(
    <StoreForm action={action} clients={[]} storeTypes={types} batches={[]} storeId="s1" canEditTypes defaultValues={saved} />,
  )

  // `movedStoreIds`: the stores the server says this merge moved.
  async function merge(from: string, into: string, sourceId: string, targetId: string, changeId: number, movedStoreIds = ['s1']) {
    const res = { ok: true as const, merged: true, option: { id: targetId, label: into }, from, affected: 1, changeId, movedStoreIds }
    vi.mocked(renameStoreTypeInline).mockResolvedValueOnce(res)
    fireEvent.click(screen.getByRole('button', { name: 'Store Type' }))
    fireEvent.click(screen.getByRole('button', { name: `Rename ${from}` }))
    const input = screen.getByRole('textbox', { name: `New name for ${from}` })
    fireEvent.change(input, { target: { value: into } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Merge' })) })
    expect(renameStoreTypeInline).toHaveBeenLastCalledWith(sourceId, into)
  }

  async function postedOpened() {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save store' })) })
    return JSON.parse(String(action.mock.lastCall![1].get('opened')))
  }

  it('posts the merged-into type as the opened one, and nothing else changes', async () => {
    form()
    await merge('Mall', 'Drive-Thru', 'a', 'b', 7)
    fireEvent.click(screen.getByRole('button', { name: 'Store Type' }))
    fireEvent.click(screen.getByRole('option', { name: /Kiosk/ }))
    expect(await postedOpened()).toEqual({ ...saved, store_type_id: 'b' })
    expect(action.mock.lastCall![1].get('store_type_id')).toBe('c')
  })

  // Someone else moved this store to b after the form opened; the merge of a moved only other stores. Taking b as the
  // opened type would hide their change, and saving c would silently write over it.
  it('keeps the opened type when the merge did not move this store', async () => {
    form()
    await merge('Mall', 'Drive-Thru', 'a', 'b', 10, ['s2'])
    fireEvent.click(screen.getByRole('button', { name: 'Store Type' }))
    fireEvent.click(screen.getByRole('option', { name: /Kiosk/ }))
    expect(await postedOpened()).toEqual(saved)
    expect(action.mock.lastCall![1].get('store_type_id')).toBe('c')
  })

  it('goes back on Undo, and a merge of another type leaves it alone', async () => {
    vi.mocked(undoStoreTypeChange).mockResolvedValueOnce({
      ok: true, action: 'merge', fromLabel: 'Mall', toLabel: 'Drive-Thru', optionId: 'b', sourceId: 'a',
      restored: 1, skipped: 0, restoredIds: { stores: ['s1'] },
    })
    vi.mocked(fetchStoreTypeOptions).mockResolvedValueOnce({ ok: true, options: types })
    form()
    await merge('Mall', 'Drive-Thru', 'a', 'b', 8)
    const offered = vi.mocked(toast.success).mock.lastCall![1] as unknown as { action: { onClick: (e: { preventDefault: () => void }) => void } }
    await act(async () => { offered.action.onClick({ preventDefault: () => {} }) })
    expect(await postedOpened()).toEqual(saved)
    await merge('Kiosk', 'Food Court', 'c', 'd', 9)
    expect(await postedOpened()).toEqual(saved)
  })
})
