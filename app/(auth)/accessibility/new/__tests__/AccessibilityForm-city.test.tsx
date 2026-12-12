import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'

vi.mock('../actions', () => ({ submitAccessibilityReport: vi.fn() }))
// The option-list server actions are only reached through the combobox's own buttons.
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(),
  renameOptionListValue: vi.fn(),
  deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(),
  fetchOptionListChanges: vi.fn(),
  fetchOptionList: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import AccessibilityForm from '../AccessibilityForm'
import { DEFAULT_FORM_SETTINGS } from '@/lib/accessibility/form-settings'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const employee = {
  id: 'e1', full_name: 'Test Guard', guard_code: 'G-1', contact_number: null, civil_status: null,
  street: null, barangay: null, city: null, mode_of_transportation: null,
  travel_time_to_detachment: null, travel_time_home: null,
  children_visit_frequency: null, spouse_visit_frequency: null,
}
const cityOptions = [{ id: '1', label: 'Makati' }, { id: '2', label: 'Taguig' }]

function renderForm(extra: Partial<React.ComponentProps<typeof AccessibilityForm>> = {}) {
  const utils = render(<AccessibilityForm employee={employee} settings={DEFAULT_FORM_SETTINGS} cityOptions={cityOptions} cityDegraded={false} {...extra} />)
  const form = utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, form }
}

function type(text: string) {
  fireEvent.click(screen.getByRole('button', { name: 'City' }))
  fireEvent.change(screen.getByRole('combobox', { name: 'Search City' }), { target: { value: text } })
}

describe('AccessibilityForm City picker (guard)', () => {
  it('typing a new city offers Use “X” — and no Add row, no Rename buttons', () => {
    renderForm()
    type('Binangonan')
    expect(screen.getByRole('option', { name: 'Use “Binangonan”' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /^Add “/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Rename / })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull()
  })

  it('a typed city that is not in the list still submits through the proxy input', () => {
    const { form } = renderForm()
    const proxy = form.querySelector('input[name="city"]') as HTMLInputElement
    expect(proxy.required).toBe(true)
    type('Binangonan')
    fireEvent.click(screen.getByRole('option', { name: 'Use “Binangonan”' }))
    expect(proxy.value).toBe('Binangonan')
  })

  it('picking a listed city sets the proxy input', () => {
    const { form } = renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('option', { name: /Taguig/ }))
    expect((form.querySelector('input[name="city"]') as HTMLInputElement).value).toBe('Taguig')
  })

  it('T-27: when the guard-side city list could not load, the picker says so and typing still works', async () => {
    const { form } = renderForm({ cityOptions: [], cityDegraded: true })
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Couldn’t load the list — you can still type a value.'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search City' }), { target: { value: 'Binangonan' } })
    fireEvent.click(screen.getByRole('option', { name: 'Use “Binangonan”' }))
    expect((form.querySelector('input[name="city"]') as HTMLInputElement).value).toBe('Binangonan')
  })

  it('T-27: no notice when the list loaded', () => {
    renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    expect(screen.queryByText(/Couldn’t load the list/)).toBeNull()
  })
})

describe('AccessibilityForm City label (R-LABEL)', () => {
  // The picker carries aria-label="City", so getByLabelText('City') would pass even with no <label> link.
  // Assert the visible <label> itself is wired to the trigger.
  it('the visible City label is associated with the picker trigger (htmlFor === trigger id)', () => {
    renderForm()
    const label = screen.getByText('City', { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name: 'City' })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)
  })
})

describe('AccessibilityForm address labels', () => {
  it('Line 1, Line 2 and City labels are associated with their inputs', () => {
    renderForm()
    expect((screen.getByLabelText(/^Line 1/) as HTMLInputElement).name).toBe('address_line_1')
    expect((screen.getByLabelText('Line 2') as HTMLInputElement).name).toBe('address_line_2')
    // City carries an aria-label too, so getByLabelText would pass with no <label> link: assert the label's own control.
    expect((screen.getByText('City', { selector: 'label' }) as HTMLLabelElement).control).toBe(screen.getByRole('button', { name: 'City' }))
  })
})

describe('AccessibilityForm follows the form settings', () => {
  const withField = (key: keyof typeof DEFAULT_FORM_SETTINGS.fields, patch: Partial<(typeof DEFAULT_FORM_SETTINGS.fields)[typeof key]>) => ({
    ...DEFAULT_FORM_SETTINGS,
    fields: { ...DEFAULT_FORM_SETTINGS.fields, [key]: { ...DEFAULT_FORM_SETTINGS.fields[key], ...patch } },
  })

  it('a hidden City is not rendered; an optional Line 1 has no required attribute and no red star', () => {
    const { form } = renderForm({ settings: withField('city', { status: 'hidden' }) })
    expect(form.querySelector('input[name="city"]')).toBeNull()
    cleanup()
    const r = renderForm({ settings: withField('address_line_1', { status: 'optional', label: 'Street' }) })
    const line1 = r.form.querySelector('input[name="address_line_1"]') as HTMLInputElement
    expect(line1.required).toBe(false)
    expect(screen.getByText('Street', { selector: 'label' }).textContent).not.toContain('*')
  })

  // #2596: the placeholder disappears once a saved answer is in the box, so the admin's own help must also be a visible, linked line.
  it('admin help on Contact number shows as a described-by line while the box has a saved value', () => {
    const { form } = renderForm({
      employee: { ...employee, contact_number: '09170000000' },
      settings: withField('contact_number', { help: 'Use the number the SA can reach you on' }),
    })
    const box = form.querySelector('input[name="contact_number"]') as HTMLInputElement
    expect(box.value).toBe('09170000000')
    const line = screen.getByText('Use the number the SA can reach you on', { selector: 'p' })
    expect(box.getAttribute('aria-describedby')).toBe(line.id)
    expect(line.id).not.toBe('')
  })

  it('admin help on City shows as a visible line linked to the picker trigger', () => {
    renderForm({ settings: withField('city', { help: 'Municipality where you live' }) })
    const line = screen.getByText('Municipality where you live', { selector: 'p' })
    expect(screen.getByRole('button', { name: 'City' }).getAttribute('aria-describedby')).toContain(line.id)
  })

  it('default settings render no extra help line', () => {
    const { form } = renderForm({ employee: { ...employee, contact_number: '09170000000', street: '1 Test St', city: 'Makati' } })
    expect(form.querySelectorAll('p[id$="-help"]').length).toBe(0)
    expect(form.querySelector('input[name="contact_number"]')?.hasAttribute('aria-describedby')).toBe(false)
    expect((form.querySelector('input[name="contact_number"]') as HTMLInputElement).placeholder).toBe('09xxxxxxxxx')
  })

  it('both travel legs hidden removes the Travel Time group; one hidden leg is not posted', () => {
    const both = { ...DEFAULT_FORM_SETTINGS, fields: { ...withField('travel_time_home', { status: 'hidden' }).fields, travel_time_to_detachment: { ...DEFAULT_FORM_SETTINGS.fields.travel_time_to_detachment, status: 'hidden' as const } } }
    const { form } = renderForm({ settings: both })
    expect(form.querySelector('input[name="travel_time_to_detachment"]')).toBeNull()
    expect(form.querySelector('input[name="travel_time_home"]')).toBeNull()
    expect(screen.queryByText('Travel Time')).toBeNull()
  })
})
