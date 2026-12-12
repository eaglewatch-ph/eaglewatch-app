import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const addStoreType = vi.fn()
const updateStoreType = vi.fn()
const deleteStoreType = vi.fn()
vi.mock('../actions', () => ({
  addStoreType: (...a: unknown[]) => addStoreType(...a),
  updateStoreType: (...a: unknown[]) => updateStoreType(...a),
  deleteStoreType: (...a: unknown[]) => deleteStoreType(...a),
}))

import StoreTypesTable from '../StoreTypesTable'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { failedText } from '@/lib/ui/failure-text'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const data = [{ id: 't1', name: 'Mall Branch', client_id: null }] as never
const reload = vi.fn()
const realLocation = window.location

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, reload } })
  window.confirm = vi.fn(() => false)
})
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
})

function openEdit() {
  render(<StoreTypesTable initialData={data} clients={[]} />)
  fireEvent.click(screen.getByRole('button', { name: /edit/i }))
  return screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement
}

describe('StoreTypesTable error handling', () => {
  it('a returned { error } shows inline, keeps the form open with the typed value, and does not reload', async () => {
    updateStoreType.mockResolvedValue({ error: 'A store type with that name already exists.' })
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('A store type with that name already exists.')).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
    // Same DOM node (not remounted) and the typed text survived.
    expect(screen.getByPlaceholderText(/Store type e\.g\./)).toBe(input)
    expect(input.value).toBe('Typed value')
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('a rejected promise shows inline, keeps the form open, and does not reload', async () => {
    updateStoreType.mockRejectedValue(new Error('Read-only access'))
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(failedText('Save'))).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Typed value')
  })

  it('{ ok: true } reloads', async () => {
    updateStoreType.mockResolvedValue({ ok: true })
    openEdit()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(reload).toHaveBeenCalledOnce())
  })

  it('a returned delete error shows inline and does not reload', async () => {
    deleteStoreType.mockResolvedValue({ error: '“Mall Branch” is still used by 2 stores. Pick another type on those stores first.' })
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(/is still used by 2 stores/)).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a rejected delete shows inline and does not reload', async () => {
    deleteStoreType.mockRejectedValue(new Error('boom'))
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    expect(await screen.findByText(failedText('Delete'))).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a signed-out save rejection shows the signed-out note and does not reload', async () => {
    updateStoreType.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    const input = openEdit()
    fireEvent.change(input, { target: { value: 'Typed value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
  })

  it('a successful delete drops the row without a reload; a returned add error keeps the add form open', async () => {
    deleteStoreType.mockResolvedValue({ ok: true })
    render(<StoreTypesTable initialData={data} clients={[]} />)
    fireEvent.click(screen.getByRole('button', { name: /delete/i }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByText('Mall Branch')).toBeNull())
    expect(reload).not.toHaveBeenCalled()

    addStoreType.mockResolvedValue({ error: 'A store type with that name already exists.' })
    fireEvent.click(screen.getByRole('button', { name: '+ Add Store Type' }))
    fireEvent.change(screen.getByPlaceholderText(/Store type e\.g\./), { target: { value: 'Mall branch' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(await screen.findByText('A store type with that name already exists.')).toBeTruthy()
    expect(reload).not.toHaveBeenCalled()
    expect((screen.getByPlaceholderText(/Store type e\.g\./) as HTMLInputElement).value).toBe('Mall branch')
  })
})
