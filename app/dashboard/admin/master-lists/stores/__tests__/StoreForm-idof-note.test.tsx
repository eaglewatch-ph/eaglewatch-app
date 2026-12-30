// The store edit form tells the editor which source decides the store's guard counts (CLAUDE.md invariant #3): the IDOF when
// the store carries any IDOF requirement, else the saved static counts. New-store callers pass nothing: no note.
// Also: a save that returns an error keeps what the person typed and picked.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => '/x' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('../../store-types/actions', () => ({
  createStoreTypeInline: vi.fn(), renameStoreTypeInline: vi.fn(), deleteStoreTypeInline: vi.fn(),
  undoStoreTypeChange: vi.fn(), fetchStoreTypeChanges: vi.fn(), fetchStoreTypeOptions: vi.fn(),
}))
vi.mock('@/lib/detachment-search', () => ({
  searchDetachments: vi.fn(async () => [{ id: 'd1', name: 'North Gate', city: null, area: null, client_name: null, status: 'operational' }]),
  getDetachmentById: vi.fn(async () => null),
}))
vi.mock('@/components/master-lists/WeeklyScheduleGrid', () => ({ default: () => null }))

import StoreForm from '../StoreForm'

afterEach(cleanup)

const renderForm = (props: Partial<React.ComponentProps<typeof StoreForm>>) =>
  render(
    <StoreForm
      action={async () => ({})} clients={[]} storeTypes={[]} batches={[]}
      defaultValues={{ ds_count: 1, ns_count: 1 }} {...props}
    />,
  )

describe('StoreForm IDOF note', () => {
  it('covered store: shows the IDOF counts, says the saved counts are unused, and flags a difference', () => {
    renderForm({ idofToday: { ds: 0, ns: 1, covers: true } })
    expect(screen.getByText(/IDOF today: 0 DS \/ 1 NS\. These saved counts are not used for this store; its permanent IDOF is the source\./)).toBeTruthy()
    expect(screen.getByText('Saved counts differ from the IDOF.')).toBeTruthy()
  })
  it('covered store whose saved counts match: no difference line', () => {
    renderForm({ idofToday: { ds: 1, ns: 1, covers: true } })
    expect(screen.queryByText('Saved counts differ from the IDOF.')).toBeNull()
  })
  it('store with no permanent IDOF: says the saved counts are used', () => {
    renderForm({ idofToday: { ds: 0, ns: 0, covers: false } })
    expect(screen.getByText("No permanent IDOF: these saved counts (plus any live temporary augmentation or reduction) are used as the store's guard counts.")).toBeTruthy()
    expect(screen.queryByText('Saved counts differ from the IDOF.')).toBeNull()
  })
  it('no idofToday (new store): no note', () => {
    renderForm({})
    expect(screen.queryByTestId('idof-count-note')).toBeNull()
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
