import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'

// The option-list server actions are only reached through the combobox's own buttons.
const undo = vi.fn()
const fetchChanges = vi.fn()
const fetchList = vi.fn()
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(),
  renameOptionListValue: vi.fn(),
  deleteOptionListValue: vi.fn(),
  undoOptionListChange: (...a: unknown[]) => undo(...a),
  fetchOptionListChanges: (...a: unknown[]) => fetchChanges(...a),
  fetchOptionList: (...a: unknown[]) => fetchList(...a),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

// LoadFailedAlert's Retry re-reads the page through useSafeRefresh (a router); only its wording is under test here.
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn() }))

import EmployeeForm from '../EmployeeForm'
import type { Employee } from '@/types/master-lists'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
beforeEach(() => vi.clearAllMocks())

const cityOptions = [{ id: '1', label: 'Makati', count: 3 }]
const religionOptions = [{ id: 'r', label: 'Roman Catholic', count: 9 }]
const perms = { canAdd: false, canManage: false }

function renderForm(extra: Partial<React.ComponentProps<typeof EmployeeForm>> = {}) {
  const action = vi.fn().mockResolvedValue({})
  const utils = render(
    <EmployeeForm
      action={action}
      detachments={[]}
      userId="u1"
      now={0}
      canEdit
      cityOptions={cityOptions}
      cityPerms={perms}
      cityDegraded={false}
      religionOptions={religionOptions}
      religionPerms={perms}
      religionDegraded={false}
      {...extra}
    />,
  )
  const form = utils.container.querySelector('form') as HTMLFormElement
  return { ...utils, form, action }
}

const proxyOf = (form: HTMLFormElement, name: string) =>
  form.querySelector(`input[name="${name}"]`) as HTMLInputElement

// Native constraint validation only, in DOM order. Controls only: an ancestor
// <fieldset> matches :invalid whenever a descendant does.
const firstInvalid = (form: HTMLFormElement) =>
  form.querySelector('input:invalid, select:invalid, textarea:invalid')

// Gives every required control that comes BEFORE `stopAt` (DOM order) a valid
// value, so the first :invalid control is the thing under test. Derived at run
// time: a newly added required field cannot silently break the assertion.
function fillRequiredBefore(form: HTMLFormElement, stopAt: Element) {
  const controls = Array.from(
    form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      'input[required], select[required], textarea[required]',
    ),
  )
  for (const el of controls) {
    if (el === stopAt) break
    if (el.getAttribute('aria-hidden') === 'true') continue // combobox proxies
    let value = 'x'
    if (el instanceof HTMLSelectElement) {
      value = Array.from(el.options).find((o) => o.value !== '')?.value ?? ''
    } else if (el instanceof HTMLInputElement) {
      if (el.type === 'date') value = '1990-01-01'
      else if (el.type === 'number') value = el.min || '1'
      else if (el.type === 'email') value = 'a@b.co'
    }
    fireEvent.change(el, { target: { value } })
  }
}

function pick(triggerName: string, optionName: string) {
  fireEvent.click(screen.getByRole('button', { name: triggerName }))
  fireEvent.click(screen.getByRole('option', { name: new RegExp(optionName) }))
}

describe('EmployeeForm managed City + Religion', () => {
  it('Religion then City are the first invalid controls once everything before them is filled', () => {
    const { form } = renderForm()
    const religion = proxyOf(form, 'religion')
    const city = proxyOf(form, 'city')
    expect(religion.getAttribute('aria-hidden')).toBe('true')
    expect(city.getAttribute('aria-hidden')).toBe('true')

    fillRequiredBefore(form, religion)
    expect(form.checkValidity()).toBe(false)
    expect(firstInvalid(form)).toBe(religion)

    pick('Religion', 'Roman Catholic')
    expect(religion.value).toBe('Roman Catholic')

    fillRequiredBefore(form, city)
    expect(firstInvalid(form)).toBe(city)
  })

  it('submitting with City empty switches to its tab and reports validity on the City input itself', async () => {
    const { form, action } = renderForm()
    pick('Religion', 'Roman Catholic')
    const city = proxyOf(form, 'city')
    fillRequiredBefore(form, city)
    expect(firstInvalid(form)).toBe(city)

    const reported: unknown[] = []
    const focused: unknown[] = []
    vi.spyOn(HTMLInputElement.prototype, 'reportValidity').mockImplementation(function (this: HTMLInputElement) {
      reported.push(this)
      return false
    })
    vi.spyOn(HTMLFieldSetElement.prototype, 'reportValidity').mockImplementation(function (this: HTMLFieldSetElement) {
      reported.push(this)
      return false
    })
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
      focused.push(this)
    })

    // Precondition: the Address tab is hidden before submit, so the tab switch below is what the submit caused.
    const section = city.closest('[data-tab-section]') as HTMLElement
    expect(section.className).toContain('hidden')

    fireEvent.submit(form)

    expect(section.dataset.tabSection).toBe('address')
    expect(section.className).not.toContain('hidden')
    await waitFor(() => expect(reported).toContain(city))
    expect(reported.every((el) => el instanceof HTMLInputElement)).toBe(true)
    // Focus goes to the VISIBLE trigger (the proxy is a 1px invisible aria-hidden input); the bubble anchors on the proxy.
    const trigger = screen.getByRole('button', { name: 'City' })
    expect(city.previousElementSibling).toBe(trigger)
    expect(focused).toContain(trigger)
    expect(focused).not.toContain(city)
    expect(action).not.toHaveBeenCalled()
  })

  // 15d F2: reportValidity() focuses the control it reports on (here the aria-hidden proxy). The scan must end
  // with the visible picker trigger focused, and the inline message visible on it.
  it.each([
    { field: 'religion', label: 'Religion', message: 'Please choose a religion.' },
    { field: 'city', label: 'City', message: 'Please choose a city.' },
  ])('submitting with $label empty ends with focus on the visible $label trigger and its message shown', async ({ field, label, message }) => {
    const { form, action } = renderForm()
    if (field === 'city') pick('Religion', 'Roman Catholic')
    const proxy = proxyOf(form, field)
    fillRequiredBefore(form, proxy)
    expect(firstInvalid(form)).toBe(proxy)

    // What a browser does: reportValidity() runs the focusing steps for the reported control.
    vi.spyOn(HTMLInputElement.prototype, 'reportValidity').mockImplementation(function (this: HTMLInputElement) {
      this.focus()
      this.dispatchEvent(new Event('invalid'))
      return false
    })

    fireEvent.submit(form)

    const trigger = screen.getByRole('button', { name: label })
    await waitFor(() => expect(screen.getByText(message)).toBeTruthy())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(trigger.getAttribute('aria-invalid')).toBe('true')
    expect(trigger.getAttribute('aria-describedby')).toBe(screen.getByText(message).id)
    expect(action).not.toHaveBeenCalled()
  })

  it('opening City and picking Makati sets the City input to Makati', () => {
    const { form } = renderForm()
    expect(proxyOf(form, 'city').value).toBe('')
    pick('City', 'Makati')
    expect(proxyOf(form, 'city').value).toBe('Makati')
  })

  it('edit mode keeps a stored religion that is not in the list and flags it', () => {
    const { form } = renderForm({ defaultValues: { id: 'e1', religion: 'Aglipayan' } satisfies Partial<Employee> })
    expect(proxyOf(form, 'religion').value).toBe('Aglipayan')
    expect(screen.getByRole('button', { name: 'Religion' }).textContent).toContain('not in list')
  })

  it('edit mode does not enforce City / Religion as required', () => {
    const { form } = renderForm({ defaultValues: { id: 'e1' } satisfies Partial<Employee> })
    expect(proxyOf(form, 'city').required).toBe(false)
    expect(proxyOf(form, 'religion').required).toBe(false)
  })

  it.each([
    { field: 'city', label: 'City', stored: 'Parañaque', before: 'Paranaque', dialog: 'Recent changes to cities' },
    { field: 'religion', label: 'Religion', stored: 'Roman Catholic', before: 'Romn Catholic', dialog: 'Recent changes to religions' },
  ])('edit mode: an undo that restored this employee moves $label back to the old spelling', async ({ field, label, stored, before, dialog }) => {
    const options = [{ id: '3', label: stored, count: 4 }]
    undo.mockResolvedValue({
      ok: true, action: 'merge', fromLabel: before, toLabel: stored, optionId: '3', sourceId: '2',
      restored: 1, skipped: 0, restoredIds: { employees: ['emp-1'] },
    })
    fetchList.mockResolvedValue({ ok: true, options, perms: { canAdd: true, canManage: true } })
    fetchChanges.mockResolvedValue({ ok: true, changes: [{
      id: 77, action: 'merge', fromLabel: before, toLabel: stored, actorName: 'A', totalAffected: 1,
      createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null,
    }] })
    const { form } = renderForm({
      defaultValues: (field === 'city' ? { id: 'emp-1', city: stored } : { id: 'emp-1', religion: stored }) satisfies Partial<Employee>,
      cityOptions: field === 'city' ? options : cityOptions,
      religionOptions: field === 'religion' ? options : religionOptions,
      cityPerms: field === 'city' ? { canAdd: true, canManage: true } : perms,
      religionPerms: field === 'religion' ? { canAdd: true, canManage: true } : perms,
    })
    expect(proxyOf(form, field).value).toBe(stored)

    fireEvent.click(screen.getByRole('button', { name: label }))
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    const dlg = await screen.findByRole('dialog', { name: dialog })
    expect(dlg).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: `Undo: Merged “${before}” into “${stored}”` }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(proxyOf(form, field).value).toBe(before))
  })
})

// A page whose loadOptionListOrEmpty degraded passes `degraded`: the picker says the list did not load.
describe('EmployeeForm: a list that could not load says so (T-27, page-loader caller)', () => {
  const NOTICE = 'Couldn’t load the list — reload the page to pick from it.'

  it('City and Religion each show the notice only when their own list degraded', async () => {
    renderForm({ cityOptions: [], cityDegraded: true })
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(NOTICE))
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search City' }), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Religion' }))
    expect(screen.queryByText(/Couldn’t load the list/)).toBeNull()
  })

  it('shows no notice when both lists loaded', () => {
    renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    expect(screen.queryByText(/Couldn’t load the list/)).toBeNull()
  })
})

describe('EmployeeForm City + Religion labels (R-LABEL)', () => {
  // Both pickers carry an aria-label, so getByLabelText would pass even with no <label> link.
  // Assert the visible FormRow <label> itself is wired to the trigger.
  it.each(['City', 'Religion'])('the visible %s label is associated with its picker trigger', (name) => {
    renderForm()
    const label = screen.getByText(name, { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)
  })

  it('City and Religion triggers have distinct ids', () => {
    renderForm()
    expect(screen.getByRole('button', { name: 'City' }).id).not.toBe(screen.getByRole('button', { name: 'Religion' }).id)
  })
})

describe('EmployeeForm field labels', () => {
  it('the House no. / Street and Barangay labels are associated with their inputs', () => {
    renderForm()
    expect((screen.getByLabelText(/^House no\. \/ Street/) as HTMLInputElement).name).toBe('street')
    expect((screen.getByLabelText(/^Barangay/) as HTMLInputElement).name).toBe('barangay')
  })

  // Name-only comparison: the Religion / City / Target Detachment triggers carry their own aria-label or name, so
  // these assertions go through the visible <label> (its htmlFor must reach a control of the expected name).
  it.each([
    ['Guard Code', 'guard_code'], ['First Name', 'first_name'], ['Middle Name', 'middle_name'],
    ['Last Name', 'last_name'], ['Suffix', 'suffix'], ['Gender', 'gender'], ['Birth date', 'birth_date'],
    ['Civil status', 'civil_status'], ['Educational attainment', 'educational_attainment'],
    ['Contact number', 'contact_number'], ['Language', 'language'], ['Skills', 'skills'], ['Health notes', 'health'],
    ['Employment Type', 'employment_type'], ['Position', 'position'],
    ['Current address', 'address_is_current'], ['Address confirmed', 'address_is_confirmed'],
  ])('the %s label is associated with its %s control', (label, name) => {
    renderForm()
    const control = screen.getByLabelText(new RegExp(`^${label}`)) as HTMLInputElement
    expect(control.name).toBe(name)
  })

  it('the Assign to detachment label names the picker trigger (create mode)', () => {
    renderForm()
    const label = screen.getByText('Assign to detachment', { selector: 'label' }) as HTMLLabelElement
    expect(label.control?.tagName).toBe('BUTTON')
    expect(screen.getByRole('button', { name: 'Assign to detachment' })).toBe(label.control)
  })
})

// Failure caught: an edit save moving a guard to another detachment with no movement record (the picker used to post
// detachment_id on Edit; updateEmployee then ran hr_apply_employee_posting with no Guard Movement filed).
describe('EmployeeForm detachment control by mode', () => {
  it('create posts detachment_id; edit renders no detachment_id control and shows the current detachment read-only', () => {
    const create = renderForm({ detachments: [{ id: 'd1', name: 'Alpha Detachment' }] })
    expect(create.form.querySelector('[name="detachment_id"]')).not.toBeNull()
    cleanup()
    const edit = renderForm({
      detachments: [{ id: 'd1', name: 'Alpha Detachment' }],
      defaultValues: { id: 'e1', detachment_id: 'd1' } as Partial<Employee>,
    })
    expect(edit.form.querySelector('[name="detachment_id"]')).toBeNull()
    expect(screen.getByTestId('current-detachment')).toHaveTextContent('Alpha Detachment')
    expect(screen.getByRole('link', { name: 'file a Guard Movement' })).toHaveAttribute(
      'href', '/dashboard/admin/deployment/guard-movement?new=e1&type=assignment_order',
    )
  })
})

// Failure caught: a failed address lookup (no latitude, precision 'failed') reading "not set yet" instead of telling the editor the
// address could not be found.
describe('EmployeeForm edit: home pin status', () => {
  it('a failed lookup with no latitude says the address could not be found, not "not set yet"', () => {
    renderForm({ defaultValues: { id: 'e1', latitude: null, geocode_precision: 'failed' } as unknown as Partial<Employee> })
    expect(screen.getByText(/Home pin: address could not be found/)).toBeInTheDocument()
    expect(screen.queryByText(/not set yet/)).toBeNull()
  })
})

// Failure caught: the merged "Sign-in accounts" block dropping a linked login's address from the post, so a save clears the
// profile email / lets the auto-linker misbehave; or still showing each linked address twice.
describe('EmployeeForm edit: Sign-in accounts posts the full emails[] list', () => {
  it('posts every address in the original order while linked addresses are not visible text inputs', () => {
    const { form } = renderForm({
      defaultValues: {
        id: 'e1', user_id: 'u-a', email: 'a+synthetic@example.test',
        emails: ['b+synthetic@example.test', 'waiting+synthetic@example.test'],
        linked_user_ids: ['u-b'],
      } as unknown as Partial<Employee>,
      linkedMeta: [
        { id: 'u-a', email: 'a+synthetic@example.test', fullName: 'Ana Test', lastActivity: null, lastSeen: null },
        { id: 'u-b', email: 'B+synthetic@example.test', fullName: 'Ben Test', lastActivity: null, lastSeen: null },
      ],
    })
    const fd = new FormData(form)
    expect(fd.getAll('emails[]')).toEqual([
      'a+synthetic@example.test', 'b+synthetic@example.test', 'waiting+synthetic@example.test',
    ])
    expect(fd.get('user_id')).toBe('u-a')
    expect(fd.getAll('linked_user_ids[]')).toEqual(['u-b'])
    expect(fd.get('linked_user_ids_present')).toBe('1')
    const visibleEmailInputs = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="emails[]"]'))
      .filter((i) => i.type !== 'hidden')
    expect(visibleEmailInputs.map((i) => i.value)).toEqual(['waiting+synthetic@example.test'])
    expect(screen.getByText('Waiting for first Google sign-in')).toBeInTheDocument()
  })
})

// Failure caught (#2505): a refresh that re-reads links_version from live props while the form still holds the OLD link list advances the
// check, so the stale list overwrites someone else's change; or a save of this admin's own that does not adopt the version it returned, so
// their next save looks stale.
describe('EmployeeForm edit: links_version baseline', () => {
  const edit = (links_version: number) => ({
    id: 'e1', user_id: 'u-a', email: 'a+synthetic@example.test', emails: [], linked_user_ids: ['u-b'], links_version,
  }) as unknown as Partial<Employee>
  const meta = [
    { id: 'u-a', email: 'a+synthetic@example.test', fullName: 'Ana Test', lastActivity: null, lastSeen: null },
    { id: 'u-b', email: 'b+synthetic@example.test', fullName: 'Ben Test', lastActivity: null, lastSeen: null },
  ]

  it('posts the loaded version with the links, and a refresh that brings a newer one does not advance it', () => {
    const { form, rerender, action } = renderForm({ defaultValues: edit(4), linkedMeta: meta })
    expect(new FormData(form).get('links_version')).toBe('4')
    rerender(
      <EmployeeForm
        action={action} detachments={[]} userId="u1" now={0} canEdit
        cityOptions={cityOptions} cityPerms={perms} cityDegraded={false}
        religionOptions={religionOptions} religionPerms={perms} religionDegraded={false}
        defaultValues={edit(6)} linkedMeta={meta}
      />,
    )
    expect(new FormData(form).get('links_version')).toBe('4')
  })

  it('adopts the version a save returns, so the next save posts it', async () => {
    const action = vi.fn().mockResolvedValue({ error: 'partial', linksVersion: 5 })
    const { form } = renderForm({ defaultValues: edit(4), linkedMeta: meta, action })
    fireEvent.submit(form)
    await waitFor(() => expect(new FormData(form).get('links_version')).toBe('5'))
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('adopts the pruned link list WITH its version, so the retry does not re-post the removed login (R1-B3)', async () => {
    const action = vi.fn().mockResolvedValue({ error: 'partial', linksVersion: 6, links: { userId: 'u-a', linkedUserIds: [] } })
    const { form } = renderForm({ defaultValues: edit(4), linkedMeta: meta, action })
    expect(new FormData(form).getAll('linked_user_ids[]')).toEqual(['u-b'])
    fireEvent.submit(form)
    await waitFor(() => expect(new FormData(form).get('links_version')).toBe('6'))
    expect(new FormData(form).getAll('linked_user_ids[]')).toEqual([])
    expect(new FormData(form).get('user_id')).toBe('u-a')
  })
})

// Failure caught: the Previous Employment box showing under every tab (it used to
// render below the form), a wrong tab order, or it appearing for non-guards.
describe('EmployeeForm Previous Employment tab', () => {
  const tabNames = () => screen.getAllByRole('tab').map((t) => t.textContent)

  it('adds a tab between Address and Assignment, hidden until clicked and outside the <form>', () => {
    const { form } = renderForm({ priorEmploymentPanel: <p>PRIOR-BOX</p> })
    expect(tabNames()).toEqual(['Personal Information', 'Address Information', 'Previous Employment', 'Assignment Details'])

    const panel = document.getElementById('panel-prior-employment') as HTMLElement
    expect(panel.getAttribute('role')).toBe('tabpanel')
    expect(panel.getAttribute('aria-labelledby')).toBe('tab-prior-employment')
    expect(form.contains(panel)).toBe(false)
    expect(panel.classList.contains('hidden')).toBe(true)
    expect(panel.textContent).toContain('PRIOR-BOX')

    fireEvent.click(screen.getByRole('tab', { name: 'Previous Employment' }))
    expect(panel.classList.contains('hidden')).toBe(false)
    expect(document.getElementById('panel-address')!.classList.contains('hidden')).toBe(true)
  })

  it('routes Next/Prev through the new tab', () => {
    renderForm({ priorEmploymentPanel: <p>PRIOR-BOX</p> })
    const panel = document.getElementById('panel-prior-employment') as HTMLElement
    const assignment = document.getElementById('panel-assignment') as HTMLElement
    const address = document.getElementById('panel-address') as HTMLElement
    fireEvent.click(within(address).getByRole('button', { name: 'Next' }))
    expect(panel.classList.contains('hidden')).toBe(false)
    fireEvent.click(within(panel).getByRole('button', { name: 'Next' }))
    expect(assignment.classList.contains('hidden')).toBe(false)
    fireEvent.click(within(assignment).getByRole('button', { name: 'Prev' }))
    expect(panel.classList.contains('hidden')).toBe(false)
  })

  // Failure caught: the profile's /edit#prior-employment link landing on Personal with the editor hidden.
  it('opens on Previous Employment when the URL hash is #prior-employment, only when the panel exists', () => {
    window.location.hash = '#prior-employment'
    try {
      renderForm({ priorEmploymentPanel: <p>PRIOR-BOX</p> })
      expect(document.getElementById('panel-prior-employment')!.classList.contains('hidden')).toBe(false)
      expect(document.getElementById('panel-personal')!.classList.contains('hidden')).toBe(true)
      cleanup()
      renderForm()
      expect(document.getElementById('panel-personal')!.classList.contains('hidden')).toBe(false)
    } finally {
      window.location.hash = ''
    }
  })

  it('keeps today\'s three tabs without the prop', () => {
    renderForm()
    expect(tabNames()).toEqual(['Personal Information', 'Address Information', 'Assignment Details'])
    expect(document.getElementById('panel-prior-employment')).toBeNull()
  })
})

// Failure caught: a failed server read used to give an empty picker that reads as "nothing to pick".
describe('EmployeeForm failed picker reads', () => {
  it('shows "Couldn\'t load …" above the account and detachment pickers that failed, and nothing when all loaded', () => {
    renderForm()
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
    cleanup()
    renderForm({ loadFailures: ['accounts', 'detachments'] })
    expect(screen.getByText(/Couldn't load the account list/)).toBeTruthy()
    expect(screen.getByText(/Couldn't load the detachment list/)).toBeTruthy()
  })

  // Failure caught (R4-B2): the alerts sat inside the assignment fieldset, so a read-only admin got a natively disabled Retry.
  it('keeps each Retry outside the disabled fieldsets, so a read-only admin can use it', () => {
    renderForm({ canEdit: false, loadFailures: ['accounts', 'detachments'] })
    const retries = screen.getAllByRole('button', { name: 'Retry' }) as HTMLButtonElement[]
    expect(retries).toHaveLength(2)
    for (const r of retries) {
      expect(r.closest('fieldset[disabled]')).toBeNull()
      expect(r.matches(':disabled')).toBe(false)
    }
  })
})

// Failure caught (R4-B1): the Create page re-renders (a picker's Retry refreshes it) with the application read failed; the form, once
// shown, was unmounted and everything typed was lost.
describe('EmployeeForm withheld latch', () => {
  it('renders nothing while withheld, mounts when allowed, and keeps what was typed when withheld again', () => {
    const props = {
      action: vi.fn().mockResolvedValue({}), detachments: [], userId: 'u1', now: 0, canEdit: true,
      cityOptions, cityPerms: perms, cityDegraded: false, religionOptions, religionPerms: perms, religionDegraded: false,
    }
    const { container, rerender } = render(<EmployeeForm {...props} withheld />)
    expect(container.querySelector('form')).toBeNull()
    rerender(<EmployeeForm {...props} withheld={false} />)
    const form = container.querySelector('form') as HTMLFormElement
    fireEvent.change(proxyOf(form, 'first_name'), { target: { value: 'Typed' } })
    rerender(<EmployeeForm {...props} withheld />)
    expect(container.querySelector('form')).toBe(form)
    expect(proxyOf(form, 'first_name').value).toBe('Typed')
  })
})

// Failure caught: a save error naming one field (guard code in use) showed only as a banner at the top of whichever tab was open,
// so the admin on the Assignment tab never saw which input to fix.
describe('EmployeeForm field-bound save error', () => {
  it('opens the field\'s tab, marks the input invalid and shows the sentence under it', async () => {
    const text = 'Guard code "G-1" is already in use by another employee.'
    const action = vi.fn().mockResolvedValue({ error: text, field: 'guard_code' })
    const { form } = renderForm({ action, defaultValues: { id: 'e1', guard_code: 'G-1', position: 'Security Guard' } as Partial<Employee> })
    fireEvent.click(screen.getByRole('tab', { name: 'Assignment Details' }))
    expect(document.getElementById('panel-personal')!.classList.contains('hidden')).toBe(true)

    fireEvent.submit(form)

    const input = document.getElementById('employee-guard-code') as HTMLInputElement
    // aria-invalid paints in the render that receives the error; the tab opens in the effect after it (issue #289): wait for both.
    await waitFor(() => {
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(document.getElementById('panel-personal')!.classList.contains('hidden')).toBe(false)
    })
    const under = document.getElementById(input.getAttribute('aria-describedby')!)
    expect(under?.textContent).toBe(text)
  })

  // Failure caught: the field's tab opened but its section was collapsed by the admin, so the sentence and focus stayed hidden.
  it('also expands the field\'s section when the admin had collapsed it', async () => {
    const action = vi.fn().mockResolvedValue({ error: 'Guard code "G-1" is already in use by another employee.', field: 'guard_code' })
    const { form } = renderForm({ action, defaultValues: { id: 'e1', guard_code: 'G-1', position: 'Security Guard' } as Partial<Employee> })
    fireEvent.click(screen.getByRole('button', { name: 'Personal Information' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Assignment Details' }))
    const section = screen.getByRole('button', { name: 'Personal Information', expanded: false })
    expect(section).toBeTruthy()

    fireEvent.submit(form)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Personal Information' }).getAttribute('aria-expanded')).toBe('true'))
  })
})
