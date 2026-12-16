// UniformReleaseForm only ever creates, so unlike OffenseForm it binds no record to the picker.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

const createRelease = vi.fn()
vi.mock('../actions', () => ({ createUniformRelease: (...a: unknown[]) => createRelease(...a) }))
const fetchList = vi.fn()
const addValue = vi.fn()
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: (...a: unknown[]) => addValue(...a),
  renameOptionListValue: vi.fn(),
  deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(),
  fetchOptionListChanges: vi.fn(),
  fetchOptionList: (...a: unknown[]) => fetchList(...a),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }))

import UniformReleaseForm from '../UniformReleaseForm'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

describe('UniformReleaseForm managed Item name picker', () => {
  it('loads the uniform_item list lazily and picking an item fills item_name', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'Polo shirt', count: 5 }], perms: { canAdd: false, canManage: false } })
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    const proxy = container.querySelector('input[name="item_name"]') as HTMLInputElement
    expect(proxy.required).toBe(true)
    // The lazy read waits for the page's stream to settle (lib/ui/stream-settled.ts), one tick.
    await waitFor(() => expect(fetchList).toHaveBeenCalledWith('uniform_item'))
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    fireEvent.click(await screen.findByRole('option', { name: /Polo shirt/ }))
    expect(proxy.value).toBe('Polo shirt')
  })

  it('a viewer who cannot add may still type a new item name (it joins the list on save)', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [], perms: { canAdd: false, canManage: false } })
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Item name' }), { target: { value: 'Raincoat' } })
    fireEvent.click(await screen.findByRole('option', { name: 'Use “Raincoat”' }))
    expect((container.querySelector('input[name="item_name"]') as HTMLInputElement).value).toBe('Raincoat')
  })

  it('T-27: a list that fails to load shows the notice in the picker', async () => {
    fetchList.mockResolvedValue({ ok: false, error: 'Couldn’t load the list.' })
    render(<UniformReleaseForm employeeId="emp-1" />)
    await waitFor(() => expect(fetchList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Couldn’t load the list — you can still type a value.'))
  })

  it('a click on blank popover content keeps the popover open (picker is not inside a <label>)', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [], perms: { canAdd: true, canManage: false } })
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    const trigger = screen.getByRole('button', { name: 'Item name' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByText('No matches.'))
    expect(screen.getByRole('combobox', { name: 'Search Item name' })).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.closest('label')).toBeNull()
    expect(container.querySelector(`label[for="${trigger.id}"]`)).not.toBeNull()
  })
})

// Failure caught: a save whose call rejected (network drop, deploy) left an unhandled rejection, no message and a form that never
// told the user whether the record landed; and with <form action>, React cleared the typed fields so the retry toast's "your changes
// are still here" was false.
describe('UniformReleaseForm rejected save', () => {
  it('shows the fixed retry text, keeps the typed values and Save comes back (not stuck on "Saving…")', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'Polo shirt', count: 5 }], perms: { canAdd: false, canManage: false } })
    createRelease.mockRejectedValue(new Error('fetch failed: secret-host'))
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    await waitFor(() => expect(fetchList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    fireEvent.click(await screen.findByRole('option', { name: /Polo shirt/ }))
    fireEvent.change(container.querySelector('input[name="issued_at"]') as HTMLInputElement, { target: { value: '2026-12-01' } })
    fireEvent.change(container.querySelector('input[name="size"]') as HTMLInputElement, { target: { value: 'XL' } })
    fireEvent.change(container.querySelector('textarea[name="remarks"]') as HTMLTextAreaElement, { target: { value: 'Two sets' } })
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText('Save failed — check your connection and try again. It may already be saved.')).toBeTruthy()
    expect(screen.queryByText(/secret-host/)).toBeNull()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    expect((container.querySelector('input[name="size"]') as HTMLInputElement).value).toBe('XL')
    expect((container.querySelector('textarea[name="remarks"]') as HTMLTextAreaElement).value).toBe('Two sets')
    expect((container.querySelector('input[name="issued_at"]') as HTMLInputElement).value).toBe('2026-12-01')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
  })
})

// Failure caught (#235): form.reset() cleared the plain fields but not the Item picker, which keeps its pick in React state,
// so the previous item carried into the next release.
describe('UniformReleaseForm successful save', () => {
  it('clears the picked item, so the next entry starts with no item', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'Polo shirt', count: 5 }], perms: { canAdd: false, canManage: false } })
    createRelease.mockResolvedValue({ ok: true })
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    await waitFor(() => expect(fetchList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    fireEvent.click(await screen.findByRole('option', { name: /Polo shirt/ }))
    expect((container.querySelector('input[name="item_name"]') as HTMLInputElement).value).toBe('Polo shirt')
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText('Saved.')).toBeTruthy()
    expect((createRelease.mock.calls[0][0] as FormData).get('item_name')).toBe('Polo shirt')
    expect((container.querySelector('input[name="item_name"]') as HTMLInputElement).value).toBe('')
    expect(screen.getByRole('button', { name: 'Item name' }).textContent).not.toContain('Polo shirt')
  })

  // Failure caught (PR #259 R1-B1): remounting the picker to clear it threw away its own list edits, so an item added
  // during this visit vanished from the next entry's list.
  it('keeps an item added during this visit in the list after the save clears the pick', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'Polo shirt', count: 5 }], perms: { canAdd: true, canManage: false } })
    addValue.mockResolvedValue({ ok: true, option: { id: 'n1', label: 'Raincoat', count: 0 }, created: true, viaAlias: false })
    createRelease.mockResolvedValue({ ok: true })
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    await waitFor(() => expect(fetchList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Item name' }), { target: { value: 'Raincoat' } })
    fireEvent.click(screen.getByRole('option', { name: /^Add “Raincoat”/ }))
    await waitFor(() => expect((container.querySelector('input[name="item_name"]') as HTMLInputElement).value).toBe('Raincoat'))
    // Save stays disabled until the add has settled, as it is for a real user.
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    expect(await screen.findByText('Saved.')).toBeTruthy()
    expect((container.querySelector('input[name="item_name"]') as HTMLInputElement).value).toBe('')
    fireEvent.click(screen.getByRole('button', { name: 'Item name' }))
    expect(await screen.findByRole('option', { name: /Raincoat/ })).toBeTruthy()
  })
})

// Failure caught: the fields stayed editable while the save ran, so text typed during the request was silently wiped by the
// success reset (the FormData had already been captured).
describe('UniformReleaseForm pending save', () => {
  it('locks the fields while the save runs and frees them when it finishes', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [], perms: { canAdd: false, canManage: false } })
    let finish: (v: { ok: true }) => void = () => {}
    createRelease.mockReturnValue(new Promise((r) => { finish = r }))
    const { container } = render(<UniformReleaseForm employeeId="emp-1" />)
    const size = container.querySelector('input[name="size"]') as HTMLInputElement
    const remarks = container.querySelector('textarea[name="remarks"]') as HTMLTextAreaElement
    fireEvent.change(size, { target: { value: 'XL' } })
    fireEvent.submit(container.querySelector('form') as HTMLFormElement)
    await waitFor(() => expect(size.matches(':disabled')).toBe(true))
    expect(remarks.matches(':disabled')).toBe(true)
    expect((createRelease.mock.calls[0][0] as FormData).get('size')).toBe('XL')
    finish({ ok: true })
    await waitFor(() => expect(size.matches(':disabled')).toBe(false))
    expect(size.value).toBe('')
  })
})
