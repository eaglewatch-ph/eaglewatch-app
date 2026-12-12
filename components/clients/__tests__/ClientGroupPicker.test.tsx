import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react'

const { createClientGroup, toast } = vi.hoisted(() => ({
  createClientGroup: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('@/app/dashboard/admin/clients/companies/group-actions', () => ({ createClientGroup }))
vi.mock('sonner', () => ({ toast }))

import ClientGroupPicker from '../ClientGroupPicker'

const groups = [
  { id: 'g1', name: 'Ayala Properties' },
  { id: 'g2', name: 'SM Group' },
]

function renderInForm(props: Partial<React.ComponentProps<typeof ClientGroupPicker>> = {}) {
  const utils = render(<form><ClientGroupPicker groups={groups} {...props} /></form>)
  const form = utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, form }
}

function search(text: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Group' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Search Group' }), { target: { value: text } })
}

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('ClientGroupPicker', () => {
  it('renders the groups as options, submits the default id under client_group_id; empty means no group', () => {
    const { form } = renderInForm({ defaultValue: 'g2' })
    expect(new FormData(form).get('client_group_id')).toBe('g2')
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('SM Group')
    fireEvent.click(screen.getByRole('button', { name: 'Group' }))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Ayala Properties', 'SM Group'])
    cleanup()
    const { form: blank } = renderInForm()
    expect(new FormData(blank).get('client_group_id')).toBe('')
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('— No group —')
  })

  it('typing narrows the list; no-match text says "No matching group."', () => {
    renderInForm()
    search('ayala')
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Ayala Properties'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Group' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No matching group.')).toBeInTheDocument()
  })

  it('no Add row when canAddGroup is false (the default)', () => {
    renderInForm()
    search('North')
    expect(screen.queryByRole('option', { name: /Add/ })).toBeNull()
  })

  it('Add creates the group, selects it, and keeps it in the list', async () => {
    createClientGroup.mockResolvedValueOnce({ ok: true, id: 'g3', name: 'North', existed: false })
    const { form } = renderInForm({ canAddGroup: true })
    search('North')
    fireEvent.click(screen.getByRole('option', { name: 'Add “North” as a new group' }))
    await waitFor(() => expect(new FormData(form).get('client_group_id')).toBe('g3'))
    expect(createClientGroup).toHaveBeenCalledWith('North')
    expect(toast.success).toHaveBeenCalledWith('Added group “North”.')
    expect(screen.getByRole('button', { name: 'Group' })).toHaveTextContent('North')
    search('north')
    expect(screen.getByRole('option', { name: 'North' })).toBeInTheDocument()
  })

  it('an existing group is selected and the toast says so', async () => {
    createClientGroup.mockResolvedValueOnce({ ok: true, id: 'g1', name: 'Ayala Properties', existed: true })
    const { form } = renderInForm({ canAddGroup: true })
    search('ayala  properties ')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(new FormData(form).get('client_group_id')).toBe('g1'))
    expect(toast.success).toHaveBeenCalledWith('“Ayala Properties” already exists — selected it.')
  })

  it('an { error } toasts it and keeps the old value and the open menu', async () => {
    createClientGroup.mockResolvedValueOnce({ error: 'Group name is required' })
    const { form } = renderInForm({ canAddGroup: true, defaultValue: 'g2' })
    search('North')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Group name is required'))
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(new FormData(form).get('client_group_id')).toBe('g2')
  })

  it('a rate-limit result shows its message sentence, not the machine code', async () => {
    createClientGroup.mockResolvedValueOnce({ error: 'rate_limit_exceeded', message: 'You are going too fast. Try again in 30 seconds.', retryAfter: 30 })
    const { form } = renderInForm({ canAddGroup: true, defaultValue: 'g2' })
    search('North')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You are going too fast. Try again in 30 seconds.'))
    expect(toast.error).not.toHaveBeenCalledWith('rate_limit_exceeded')
    expect(new FormData(form).get('client_group_id')).toBe('g2')
  })

  it('a rejected add shows a fixed sentence, keeps the value, and reports busy then idle', async () => {
    createClientGroup.mockRejectedValueOnce(new Error('Failed to fetch'))
    const onBusyChange = vi.fn()
    const { form } = renderInForm({ canAddGroup: true, defaultValue: 'g2', onBusyChange })
    search('North')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Couldn’t add the group — check your connection, or reload the page, and try again.'))
    expect(new FormData(form).get('client_group_id')).toBe('g2')
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])
  })

  it('an Add that resolves after the user picked another group keeps the user’s pick', async () => {
    let resolve!: (v: unknown) => void
    createClientGroup.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const { form } = renderInForm({ canAddGroup: true, defaultValue: 'g1' })
    search('North')
    fireEvent.click(screen.getByRole('option', { name: /^Add/ }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Group' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('option', { name: 'SM Group' }))
    await act(async () => { resolve({ ok: true, id: 'g3', name: 'North', existed: false }) })
    expect(new FormData(form).get('client_group_id')).toBe('g2')
    expect(toast.success).toHaveBeenCalledWith('Added group “North” — your other selection was kept.')
  })
})
