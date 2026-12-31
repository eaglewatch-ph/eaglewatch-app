import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const addStoreType = vi.fn()
const updateStoreType = vi.fn()
const deleteStoreType = vi.fn()
vi.mock('../actions', () => ({
  addStoreType: (...a: unknown[]) => addStoreType(...a),
  updateStoreType: (...a: unknown[]) => updateStoreType(...a),
  deleteStoreType: (...a: unknown[]) => deleteStoreType(...a),
}))

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))

import StoreTypesTable from '../StoreTypesTable'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { failedText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const data = [{ id: 't1', name: 'Mall Branch', client_id: null }] as never

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  window.confirm = vi.fn(() => false)
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
  vi.unstubAllGlobals()
})

function openEdit() {
  render(<StoreTypesTable initialData={data} clients={[]} />)
  fireEvent.click(screen.getByRole('button', { name: /edit/i }))
  return screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement
}

describe('StoreTypesTable error handling', () => {
  it('a returned { error } shows inline, keeps the form open with the typed value, and does not refresh', async () => {
    updateStoreType.mockResolvedValue({ error: 'A store type with that name already exists.' })
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A store type with that name already exists.')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    // Same DOM node (not remounted) and the typed text survived.
    expect(screen.getByPlaceholderText(/Store type e\.g\./)).toBe(input)
    expect(input.value).toBe('Typed value')
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('a rejected promise shows inline, keeps the form open, and refreshes once (the save may have landed)', async () => {
    updateStoreType.mockRejectedValue(new Error('Read-only access'))
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(failedText('Save'))).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Typed value')
  })

  // The action revalidates the page itself, so a client refresh on top was a second full render of it.
  it('{ ok: true } closes the form, says so and adds no client refresh', async () => {
    updateStoreType.mockResolvedValue({ ok: true })
    openEdit()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Store type saved')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
  })

  it('a returned delete error shows inline and does not refresh', async () => {
    deleteStoreType.mockResolvedValue({ error: '“Mall Branch” is still used by 2 stores. Pick another type on those stores first.' })
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(/is still used by 2 stores/)).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejected delete shows inline and does not refresh', async () => {
    deleteStoreType.mockRejectedValue(new Error('boom'))
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(failedText('Delete'))).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a signed-out save rejection shows the signed-out note and does not refresh', async () => {
    updateStoreType.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a successful delete drops the row without a refresh; a returned add error keeps the add form open', async () => {
    deleteStoreType.mockResolvedValue({ ok: true })
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByText('Mall Branch')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()

    addStoreType.mockResolvedValue({ error: 'A store type with that name already exists.' })
    fireEvent.click(screen.getByRole('button', { name: 'Add store type' }))
    fireEvent.change(screen.getByPlaceholderText(/Store type e\.g\./), { target: { value: 'Mall branch' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('A store type with that name already exists.')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Mall branch')
  })
})

// A lost client list showed "—" (no client) for a type that has one, and its edit form could save over it.
describe('StoreTypesTable when the client list did not load', () => {
  it('says "Not loaded" for a type with a client, shows a notice, and turns Add and Edit off', () => {
    render(<StoreTypesTable initialData={[{ id: 't1', name: 'Drive-Thru', client_id: 'c1' }] as never} clients={[]} clientsLost />)
    expect(screen.getByRole('cell', { name: /Not loaded/ })).toBeTruthy()
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the client list")
    expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add store type' })).toBeDisabled()
  })
})
