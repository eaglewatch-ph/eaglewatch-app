import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'

const { quickAddClient, toast } = vi.hoisted(() => ({
  quickAddClient: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient }))
vi.mock('sonner', () => ({ toast }))

import ClientPicker from '../ClientPicker'

const clients = [
  { id: 'mcd', name: "McDonald's" },
  { id: 'ps', name: 'Planet Sports' },
]

function renderInForm(props: Partial<React.ComponentProps<typeof ClientPicker>> = {}) {
  const utils = render(<form><ClientPicker clients={clients} {...props} /></form>)
  const form = utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, form }
}

function search(text: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Company' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: text } })
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('ClientPicker', () => {
  it('submits the default client id under client_id; empty means no client', () => {
    const { form } = renderInForm({ defaultValue: 'ps' })
    expect(new FormData(form).get('client_id')).toBe('ps')
    expect(screen.getByRole('button', { name: 'Company' })).toHaveTextContent('Planet Sports')
    cleanup()
    const { form: blank } = renderInForm()
    expect(new FormData(blank).get('client_id')).toBe('')
    expect(screen.getByRole('button', { name: 'Company' })).toHaveTextContent('— None —')
  })

  it('typing narrows the list; picking submits that id and reports it', () => {
    const onChange = vi.fn()
    const { form } = renderInForm({ onChange })
    search('planet')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Planet Sports'])
    fireEvent.click(screen.getByRole('option', { name: 'Planet Sports' }))
    expect(new FormData(form).get('client_id')).toBe('ps')
    expect(onChange).toHaveBeenCalledWith('ps')
  })

  it('no Add row unless canAddClient', () => {
    renderInForm()
    search('Acme')
    expect(screen.queryByRole('option', { name: /Add/ })).toBeNull()
  })

  it('Add creates the client, selects it, and keeps it in the list', async () => {
    quickAddClient.mockResolvedValueOnce({ ok: true, id: 'acme', name: 'Acme Security', existed: false })
    const onChange = vi.fn()
    const { form } = renderInForm({ canAddClient: true, onChange })
    search('Acme Security')
    fireEvent.click(screen.getByRole('option', { name: 'Add “Acme Security” as a new client' }))
    await waitFor(() => expect(new FormData(form).get('client_id')).toBe('acme'))
    expect(quickAddClient).toHaveBeenCalledWith('Acme Security')
    expect(onChange).toHaveBeenCalledWith('acme')
    expect(toast.success).toHaveBeenCalledWith('Added client “Acme Security”.')
    expect(screen.getByRole('button', { name: 'Company' })).toHaveTextContent('Acme Security')
    search('acme')
    expect(screen.getByRole('option', { name: 'Acme Security' })).toBeInTheDocument()
  })

  it('a near-duplicate selects the existing client and says so', async () => {
    quickAddClient.mockResolvedValueOnce({ ok: true, id: 'mcd', name: "McDonald's", existed: true })
    const { form } = renderInForm({ canAddClient: true })
    search('mcdonalds inc')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(new FormData(form).get('client_id')).toBe('mcd'))
    expect(toast.success).toHaveBeenCalledWith('“McDonald\'s” already exists — selected it.')
  })

  it('a failed add shows the error, keeps the menu open and the selection unchanged', async () => {
    quickAddClient.mockResolvedValueOnce({ error: 'You can view clients but not edit them.' })
    const { form } = renderInForm({ canAddClient: true, defaultValue: 'ps' })
    search('Acme')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You can view clients but not edit them.'))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(new FormData(form).get('client_id')).toBe('ps')
  })

  it('a rejected add (network / stale deploy) shows an error, keeps the menu and the selection, and ends busy', async () => {
    quickAddClient.mockRejectedValueOnce(new Error('Failed to fetch'))
    const onBusyChange = vi.fn()
    const { form } = renderInForm({ canAddClient: true, defaultValue: 'ps', onBusyChange })
    search('Acme')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t add the client — check your connection, or reload the page, and try again.'))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(new FormData(form).get('client_id')).toBe('ps')
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])
  })

  it.each([
    ['picks another client', () => fireEvent.click(screen.getByRole('option', { name: "McDonald's" })), 'mcd'],
    ['clears the selection', () => fireEvent.click(screen.getByRole('button', { name: 'Clear selection' })), ''],
  ])('an Add that resolves after the user %s keeps the user’s choice', async (_label, act2, expected) => {
    let resolve!: (v: unknown) => void
    quickAddClient.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const { form } = renderInForm({ canAddClient: true, defaultValue: 'ps' })
    search('Acme')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    // Still open with the add in flight: clear the search so the other rows show, then act.
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: '' } })
    act2()
    await act(async () => { resolve({ ok: true, id: 'acme', name: 'Acme', existed: false }) })
    expect(new FormData(form).get('client_id')).toBe(expected)
    expect(toast.success).toHaveBeenCalledWith('Added client “Acme” — your other selection was kept.')
    search('acme')
    expect(screen.getByRole('option', { name: 'Acme' })).toBeInTheDocument()
  })
})
