import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'

// The inline form's Client field is a type-to-search ClientPicker (it replaced a
// <select> over every client). Pins: the edited row's client is carried, a new pick
// is what the action receives, the Add-client row's gate, and Save waiting on an Add.

const updateStoreType = vi.fn(async (..._a: unknown[]) => ({ ok: true }))
vi.mock('../actions', () => ({
  addStoreType: vi.fn(), updateStoreType: (...a: unknown[]) => updateStoreType(...a), deleteStoreType: vi.fn(),
}))
const { quickAddClient } = vi.hoisted(() => ({ quickAddClient: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import StoreTypesTable from '../StoreTypesTable'

const data = [{ id: 't1', name: 'Drive-Thru', client_id: 'mcd' }] as never
const clients = [{ id: 'mcd', name: "McDonald's" }, { id: 'jfc', name: 'Jollibee Foods' }] as never
const realLocation = window.location

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload: vi.fn() } })
})
afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
})

function openEdit(canAddClient = false) {
  render(<StoreTypesTable initialData={data} clients={clients} canAddClient={canAddClient} />)
  fireEvent.click(screen.getByRole('button', { name: /edit/i }))
}
function search(text: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Client' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Search Client' }), { target: { value: text } })
}

describe('StoreTypesTable — Client picker', () => {
  it('editing carries the row’s client; a searched pick is what Save submits', async () => {
    openEdit()
    expect(screen.getByRole('button', { name: 'Client' })).toHaveTextContent("McDonald's")
    search('jolli')
    fireEvent.click(screen.getByRole('option', { name: 'Jollibee Foods' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(updateStoreType).toHaveBeenCalled())
    const fd = updateStoreType.mock.calls[0][1] as FormData
    expect(fd.get('client_id')).toBe('jfc')
  })

  it('no Add-client row without canAddClient', () => {
    openEdit()
    search('Acme')
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
  })

  it('Save waits while a new client is being added', async () => {
    let resolve!: (v: unknown) => void
    quickAddClient.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    openEdit(true)
    search('Acme')
    fireEvent.click(screen.getByRole('option', { name: 'Add “Acme” as a new client' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled())
    await act(async () => { resolve({ ok: true, id: 'acme', name: 'Acme', existed: false }) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled())
  })
})
