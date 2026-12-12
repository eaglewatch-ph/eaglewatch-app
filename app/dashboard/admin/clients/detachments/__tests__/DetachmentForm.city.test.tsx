import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

// The City and Uniform Type fields are managed pickers. This pins the WIRING the form is
// responsible for: which list each one is bound to, the form field name it submits
// under, that City is required, which list an Add goes to, and that the per-list
// options / perms / degraded flag reach the right picker. (The server action's own
// city-required check is covered in __tests__/app/.../city-required.test.ts.)

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => '/dashboard/admin/clients/detachments/det-1', useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
const { add } = vi.hoisted(() => ({ add: vi.fn() }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: add, renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import DetachmentForm from '../DetachmentForm'

const cityOptions = [
  { id: 'c1', label: 'Makati', count: 12 },
  { id: 'c2', label: 'Taytay', count: 3 },
]
const uniformTypeOptions = [{ id: 'u1', label: 'Type A', count: 5 }]
const NO_PERMS = { canAdd: false, canManage: false }

function renderForm(over: Partial<React.ComponentProps<typeof DetachmentForm>> = {}) {
  const action = vi.fn(async () => ({}))
  const utils = render(
    <DetachmentForm
      action={action}
      clients={[]}
      batches={[]}
      cityOptions={cityOptions}
      cityPerms={NO_PERMS}
      cityDegraded={false}
      uniformTypeOptions={uniformTypeOptions}
      uniformTypePerms={NO_PERMS}
      uniformTypeDegraded={false}
      userId="user-1"
      {...over}
    />,
  )
  const form = utils.container.querySelector('form') as HTMLFormElement
  const proxy = (name: string) => form.querySelector(`input[name="${name}"]`) as HTMLInputElement
  return { ...utils, action, form, proxy }
}

afterEach(cleanup)

// Opens the picker named `name` and returns the labels of its rows.
function rows(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
  return screen.getAllByRole('option').map((o) => o.textContent ?? '')
}
function closePicker(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: `Search ${name}` }), { key: 'Escape' })
}

describe('DetachmentForm — City and Uniform Type pickers', () => {
  it('City submits under the field name "city", carries the stored value, and is required', () => {
    const { proxy, form } = renderForm({ defaultValues: { city: 'Taytay' } })
    expect(proxy('city').value).toBe('Taytay')
    expect(proxy('city').required).toBe(true)
    expect(new FormData(form).get('city')).toBe('Taytay')
    expect(screen.getByRole('button', { name: 'City' })).toBeInTheDocument()
  })

  it('a blank City makes the form invalid on the City field (new detachment)', () => {
    const { proxy, form } = renderForm()
    expect(proxy('city').value).toBe('')
    expect(form.checkValidity()).toBe(false)
    // the first invalid control is the City proxy once the other required fields are filled
    ;(form.querySelector('input[name="name"]') as HTMLInputElement).value = 'Site A'
    expect(form.querySelector(':invalid')).toBe(proxy('city'))
  })

  it('City lists the CITY options; Uniform Type lists its own, never the other\'s', async () => {
    renderForm()
    const city = rows('City')
    expect(city.some((t) => t.includes('Makati'))).toBe(true)
    expect(city.some((t) => t.includes('Type A'))).toBe(false)
    closePicker('City')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    const type = rows('Uniform Type')
    expect(type.some((t) => t.includes('Type A'))).toBe(true)
    expect(type.some((t) => t.includes('Makati'))).toBe(false)
  })

  it('Uniform Type is its own field ("uniform_type"), optional, and does not touch City', () => {
    const { proxy } = renderForm({ defaultValues: { city: 'Makati', uniform_type: 'Type A' } })
    expect(proxy('uniform_type').value).toBe('Type A')
    expect(proxy('uniform_type').required).toBe(false)
    expect(proxy('city').value).toBe('Makati')
  })

  it('the per-list permissions reach the right picker: Rename shows for City only when City is manageable', async () => {
    renderForm({ cityPerms: { canAdd: true, canManage: true }, uniformTypePerms: NO_PERMS })
    rows('City')
    expect(screen.getByRole('button', { name: 'Rename Makati' })).toBeInTheDocument()
    closePicker('City')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    rows('Uniform Type')
    expect(screen.queryByRole('button', { name: 'Rename Type A' })).toBeNull()
  })

  it('Add from the City picker writes to the "city" list; from Uniform Type, to "uniform_type"', async () => {
    add.mockResolvedValue({ ok: true, option: { id: 'n1', label: 'Cainta', count: 0 }, created: true, viaAlias: false })
    renderForm({ cityPerms: { canAdd: true, canManage: false }, uniformTypePerms: { canAdd: true, canManage: false } })
    rows('City')
    fireEvent.change(screen.getByRole('combobox', { name: 'Search City' }), { target: { value: 'Cainta' } })
    fireEvent.click(screen.getByRole('option', { name: /^Add “Cainta”/ }))
    await waitFor(() => expect(add).toHaveBeenCalledWith('city', 'Cainta'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    add.mockClear()
    rows('Uniform Type')
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Uniform Type' }), { target: { value: 'Type Z' } })
    fireEvent.click(screen.getByRole('option', { name: /^Add “Type Z”/ }))
    await waitFor(() => expect(add).toHaveBeenCalledWith('uniform_type', 'Type Z'))
  })

  it('a degraded City list says so in the City picker only', async () => {
    renderForm({ cityDegraded: true })
    rows('City')
    expect(screen.getByText(/Couldn.t load the list/)).toBeInTheDocument()
    closePicker('City')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    rows('Uniform Type')
    expect(screen.queryByText(/Couldn.t load the list/)).toBeNull()
  })
})
