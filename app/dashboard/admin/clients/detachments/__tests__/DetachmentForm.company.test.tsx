import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within, waitFor, act } from '@testing-library/react'

// The Company field is a type-to-search ClientPicker (it replaced a <select> over
// every client). Pins the wiring the form owns: the field name it submits under,
// the label association, the Add row's gate, and the single-post-dominant Status
// default that used to hang off the select's onChange.

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), usePathname: () => '/dashboard/admin/clients/detachments/det-1', useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
const { quickAddClient } = vi.hoisted(() => ({ quickAddClient: vi.fn() }))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
// The "Part of (main detachment)" picker: capture its props, render its hidden input, and let a test "pick".
const { pickerProps } = vi.hoisted(() => ({ pickerProps: [] as Record<string, unknown>[] }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: Record<string, unknown>) => {
    pickerProps.push(p)
    return (
      <div>
        <input type="hidden" name={p.name as string} defaultValue={(p.defaultValue as string) ?? ''} data-disabled={String(!!p.disabled)} />
        <button type="button" onClick={() => (p.onChange as (d: unknown) => void)({ id: 'main-9', name: 'Main 9' })}>pick-main</button>
      </div>
    )
  },
}))

import DetachmentForm from '../DetachmentForm'

const NO_PERMS = { canAdd: false, canManage: false }
const clients = [
  { id: 'globe', name: 'Globe Telecom' },
  { id: 'ps', name: 'Planet Sports' },
]

function renderForm(over: Partial<React.ComponentProps<typeof DetachmentForm>> = {}) {
  const utils = render(
    <DetachmentForm
      action={vi.fn(async () => ({}))}
      clients={clients}
      batches={[]}
      cityOptions={[]}
      cityPerms={NO_PERMS}
      cityDegraded={false}
      uniformTypeOptions={[]}
      uniformTypePerms={NO_PERMS}
      uniformTypeDegraded={false}
      userId="user-1"
      singlePostDominantClientIds={['ps']}
      {...over}
    />,
  )
  const form = utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, form }
}

function pickCompany(text: string, option: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Company' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: text } })
  fireEvent.click(screen.getByRole('option', { name: option }))
}

afterEach(cleanup)

describe('DetachmentForm — Company picker', () => {
  it('is labelled "Company" and submits the stored client under client_id', () => {
    const { form } = renderForm({ defaultValues: { client_id: 'globe' } })
    expect(screen.getByLabelText('Company')).toBe(screen.getByRole('button', { name: 'Company' }))
    expect(new FormData(form).get('client_id')).toBe('globe')
  })

  it('search-as-you-type: typing narrows the list, picking changes the submitted id', () => {
    const { form } = renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'Company' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: 'glo' } })
    expect(within(screen.getByRole('listbox', { name: 'Company' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['Globe Telecom'])
    fireEvent.click(screen.getByRole('option', { name: 'Globe Telecom' }))
    expect(new FormData(form).get('client_id')).toBe('globe')
  })

  it('picking a single-post-dominant client on a NEW detachment defaults Status to Single Post', () => {
    const { form } = renderForm()
    expect(new FormData(form).get('status')).toBe('operational')
    pickCompany('planet', 'Planet Sports')
    expect(new FormData(form).get('status')).toBe('single_post')
    pickCompany('globe', 'Globe Telecom')
    expect(new FormData(form).get('status')).toBe('operational')
  })

  it('the Add-client row shows only with canAddClient', () => {
    renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'Company' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: 'Acme' } })
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
    cleanup()
    renderForm({ canAddClient: true })
    fireEvent.click(screen.getByRole('button', { name: 'Company' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: 'Acme' } })
    expect(screen.getByRole('option', { name: 'Add “Acme” as a new client' })).toBeInTheDocument()
  })

  it('Save waits while a new client is being added, so the old client_id is never submitted', async () => {
    let resolve!: (v: unknown) => void
    quickAddClient.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const { form } = renderForm({ canAddClient: true })
    const save = screen.getByRole('button', { name: 'Save Detachment' })
    fireEvent.click(screen.getByRole('button', { name: 'Company' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Company' }), { target: { value: 'Acme' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Acme” as a new client' }))
    await waitFor(() => expect(save).toBeDisabled())
    expect(save).toHaveTextContent('Adding client…')
    await act(async () => { resolve({ ok: true, id: 'acme', name: 'Acme', existed: false }) })
    await waitFor(() => expect(save).not.toBeDisabled())
    expect(new FormData(form).get('client_id')).toBe('acme')
  })
})

describe('DetachmentForm — Main / sub-detachment', () => {
  const lastProps = () => pickerProps[pickerProps.length - 1]

  it('with no subs, renders the Part-of picker under parent_detachment_id with the stored main as its value and label', () => {
    pickerProps.length = 0
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', parent_detachment_id: 'main-1' }, parentName: 'Main One', subCount: 0 })
    expect(screen.getByText('Part of (main detachment)')).toBeInTheDocument()
    expect(lastProps()).toMatchObject({ name: 'parent_detachment_id', defaultValue: 'main-1', defaultLabel: 'Main One' })
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-1')
    expect(screen.queryByTestId('main-detachment-note')).toBeNull()
  })

  it('the picker searches the same company, never itself, never a sub or the main office, live detachments only', () => {
    pickerProps.length = 0
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } })
    expect(lastProps().searchOpts).toEqual({
      clientId: 'globe', area: 'NCR', excludeIds: ['det-1'], onlyTopLevel: true, notMainOffice: true, activeOnly: true,
    })
  })

  it('searchOpts is a stable reference across re-renders (the picker re-searches on identity change)', () => {
    pickerProps.length = 0
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Eaglewatch main office/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Eaglewatch main office/ }))
    expect(pickerProps.length).toBeGreaterThan(1)
    expect(new Set(pickerProps.map((p) => p.searchOpts)).size).toBe(1)
  })

  it('a NEW detachment excludes no id, and the opts follow the Company picker', () => {
    pickerProps.length = 0
    renderForm()
    expect((lastProps().searchOpts as { excludeIds: string[] }).excludeIds).toEqual([])
    expect((lastProps().searchOpts as { clientId?: string }).clientId).toBeUndefined()
    pickCompany('globe', 'Globe Telecom')
    expect((lastProps().searchOpts as { clientId?: string }).clientId).toBe('globe')
  })

  it('a main detachment (subCount 2): the picker is replaced by the note, and the main-office box is disabled', () => {
    pickerProps.length = 0
    const { form } = renderForm({ defaultValues: { id: 'det-1' }, subCount: 2 })
    expect(pickerProps).toHaveLength(0)
    expect(screen.getByTestId('main-detachment-note')).toHaveTextContent('Main detachment · 2 sub-detachments')
    expect(screen.getByRole('checkbox', { name: /Eaglewatch main office/ })).toBeDisabled()
    expect(new FormData(form).get('parent_detachment_id')).toBeNull()
  })

  it('the main-office box submits "on" when ticked, and is disabled while a main detachment is set', () => {
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } })
    const box = screen.getByRole('checkbox', { name: /Eaglewatch main office/ })
    expect(box).not.toBeDisabled()
    fireEvent.click(box)
    expect(new FormData(form).get('is_main_office')).toBe('on')
    // choosing a main detachment unticks and locks it: a sub can never be the main office
    fireEvent.click(screen.getByRole('button', { name: 'pick-main' }))
    expect(box).toBeDisabled()
    expect(box).not.toBeChecked()
    expect(new FormData(form).get('is_main_office')).toBeNull()
  })

  it('editing: changing the Company locks the Part-of picker, says why, and KEEPS submitting the stored main (no silent unlink)', () => {
    pickerProps.length = 0
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', parent_detachment_id: 'main-1' }, parentName: 'Main One' })
    expect(lastProps()).toMatchObject({ defaultValue: 'main-1', disabled: false })
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-1')
    expect(screen.queryByTestId('part-of-company-hint')).toBeNull()
    pickCompany('planet', 'Planet Sports')
    expect(lastProps()).toMatchObject({ defaultValue: 'main-1', defaultLabel: 'Main One', disabled: true })
    expect(screen.getByTestId('part-of-company-hint')).toHaveTextContent('This is a sub-detachment of Main One. Unlink it from its main detachment first (on the main detachment\'s page), then change its company.')
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-1')
    // the main-office box stays disabled and unticked while the stored parent is kept
    expect(screen.getByRole('checkbox', { name: /Eaglewatch main office/ })).toBeDisabled()
    // back to the saved company: the stored main returns and the picker unlocks
    pickCompany('globe', 'Globe Telecom')
    expect(lastProps()).toMatchObject({ defaultValue: 'main-1', disabled: false })
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-1')
    expect(screen.queryByTestId('part-of-company-hint')).toBeNull()
  })

  it('editing a detachment with NO stored main: changing the Company shows the "save first" hint', () => {
    pickerProps.length = 0
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } })
    pickCompany('planet', 'Planet Sports')
    expect(lastProps()).toMatchObject({ disabled: true })
    expect(screen.getByTestId('part-of-company-hint')).toHaveTextContent('Save the company change first, then pick the main detachment.')
    expect(screen.getByTestId('part-of-company-hint')).not.toHaveTextContent('Unlink')
  })

  it('a NEW detachment never locks the picker when a company is chosen', () => {
    pickerProps.length = 0
    renderForm()
    pickCompany('globe', 'Globe Telecom')
    expect(lastProps()).toMatchObject({ disabled: false })
    expect(screen.queryByTestId('part-of-company-hint')).toBeNull()
  })

  it('a stored main office shows ticked', () => {
    renderForm({ defaultValues: { id: 'det-1', is_main_office: true } })
    expect(screen.getByRole('checkbox', { name: /Eaglewatch main office/ })).toBeChecked()
  })
})

describe('DetachmentForm — McDo store type', () => {
  const MCDO = '68b884c5-3658-43e8-b386-bbe68c14022e'
  const mcdoClients = [...clients, { id: MCDO, name: 'McDonalds' }]
  const radio = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement

  it('shows only while the company is McDonald\'s and posts the baseline it loaded', () => {
    // Failure caught: the field posted for another client, or a stale baseline posted so a save reads as a change.
    const { form } = renderForm({
      clients: mcdoClients, defaultValues: { id: 'det-1', client_id: 'globe' },
      mcdoStoreType: { classification: 'franchise', linkedStoreCode: null, canClassify: true },
    })
    expect(screen.queryByText('McDo store type')).toBeNull()
    pickCompany('mcdo', 'McDonalds')
    expect(screen.getByText('McDo store type')).toBeInTheDocument()
    const fd = new FormData(form)
    expect(fd.get('mcdo_store_type')).toBe('franchise')
    expect(fd.get('mcdo_store_type_expected')).toBe('franchise')
    pickCompany('globe', 'Globe Telecom')
    expect(new FormData(form).get('mcdo_store_type')).toBeNull()
  })

  it('the group is disabled for a viewer who cannot classify, and Franchise is disabled for a linked post', () => {
    // Failure caught: a read-only viewer could post a change the server must then refuse, or a linked post could be offered Franchise.
    renderForm({
      clients: mcdoClients, defaultValues: { id: 'det-1', client_id: MCDO },
      mcdoStoreType: { classification: null, linkedStoreCode: null, canClassify: false },
    })
    expect(radio('Corporate — link on Reconcile')).toBeDisabled()
    expect(radio('Franchise')).toBeDisabled()
    expect(screen.getByText('Read-only access to McDo reconciliation.')).toBeInTheDocument()
    cleanup()
    renderForm({
      clients: mcdoClients, defaultValues: { id: 'det-1', client_id: MCDO },
      mcdoStoreType: { classification: null, linkedStoreCode: '412', canClassify: true },
    })
    expect(radio('Corporate — link on Reconcile')).not.toBeDisabled()
    expect(radio('Franchise')).toBeDisabled()
    expect(screen.getByText('Linked to store 412 — unlink on Reconcile first.')).toBeInTheDocument()
  })
})
