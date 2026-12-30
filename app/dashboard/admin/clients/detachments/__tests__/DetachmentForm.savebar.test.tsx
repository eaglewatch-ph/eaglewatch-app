import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'

const { writeParams } = vi.hoisted(() => ({ writeParams: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams, readParams: vi.fn(), hrefWith: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
const { loadPeople } = vi.hoisted(() => ({ loadPeople: vi.fn() }))
vi.mock('../[id]/supervisors-tab/load-actions', () => ({ loadNewDetachmentSupervisors: loadPeople }))
vi.mock('../[id]/supervisors-tab/PromoteGuardModal', () => ({ default: () => null }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
// The real picker changes its hidden input programmatically (no bubbling `change`) and reports through onChange.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: Record<string, unknown>) => (
    <>
      <input type="hidden" name={p.name as string} defaultValue={(p.defaultValue as string) ?? ''} />
      <button type="button" data-testid={`clear-${p.name as string}`}
        onClick={() => (p.onChange as ((d: null) => void) | undefined)?.(null)}>clear</button>
    </>
  ),
}))

import DetachmentForm, { FORM_ID } from '../DetachmentForm'

const NO_PERMS = { canAdd: false, canManage: false }
function renderForm(action = vi.fn(async () => ({})), over: Partial<React.ComponentProps<typeof DetachmentForm>> = {}) {
  const utils = render(
    <DetachmentForm action={action} clients={[{ id: 'globe', name: 'Globe Telecom' }]} batches={[]}
      cityOptions={[]} cityPerms={NO_PERMS} cityDegraded={false}
      uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false} userId="user-1" {...over} />,
  )
  return { ...utils, form: utils.container.querySelector(`form#${FORM_ID}`) as HTMLFormElement }
}

afterEach(() => { cleanup(); writeParams.mockReset() })

describe('DetachmentForm — save bar', () => {
  it('Save sits in the bar, outside the form, and submits it through the form attribute', () => {
    const { form } = renderForm()
    const bar = screen.getByTestId('save-bar')
    const save = screen.getByRole('button', { name: 'Save Detachment' })
    expect(form.contains(bar)).toBe(false)
    expect(bar.contains(save)).toBe(true)
    expect(save).toHaveAttribute('type', 'submit')
    expect(save).toHaveAttribute('form', FORM_ID)
  })

  it('shows "Unsaved changes" after an edit, and clears it after a successful save', async () => {
    const { form } = renderForm(vi.fn(async () => ({ ok: true })))
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    fireEvent.change(form.querySelector('[name="name"]')!, { target: { value: 'New name' } })
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    await act(async () => { fireEvent.submit(form) })
    await waitFor(() => expect(screen.getByText(/Saved ✓/)).toBeInTheDocument())
    expect(screen.queryByText('Unsaved changes')).toBeNull()
  })

  it('a required field on a hidden tab opens that tab and says where to look', async () => {
    const { form } = renderForm()
    fireEvent.click(screen.getByRole('tab', { name: 'Documents & Billing' }))
    await act(async () => { form.checkValidity() })
    expect(screen.getByRole('tab', { name: 'Basic Info' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByTestId('save-bar')).toHaveTextContent('Fix the highlighted field on Basic Info')
    // the jump is remembered like any tab change (basic clears the param)
    expect(writeParams).toHaveBeenLastCalledWith(expect.any(Function), { shallow: true })
    const sp = new URLSearchParams('tab=dmc-billing')
    writeParams.mock.lastCall![0](sp)
    expect(sp.has('tab')).toBe(false)
  })

  it('the "fix the highlighted field" note goes away on the next submit', async () => {
    const { form } = renderForm()
    await act(async () => { form.checkValidity() })
    expect(screen.getByTestId('save-bar')).toHaveTextContent('Fix the highlighted field on Basic Info')
    fireEvent.submit(form) // reaching onSubmit means the browser found the form valid
    expect(screen.getByTestId('save-bar')).not.toHaveTextContent('Fix the highlighted field')
  })

  it('the tab bar is sticky', () => {
    renderForm()
    expect(screen.getByRole('tablist').parentElement!.className).toMatch(/\bsticky\b/)
  })

  it('a "missing field" request from the completeness list opens that tab (C-jump)', async () => {
    renderForm()
    const { requestFocusField } = await import('@/lib/detachments/focus-field')
    await act(async () => { requestFocusField({ tab: 'dar', field: 'batch_id' }) })
    expect(screen.getByRole('tab', { name: 'Timekeeping & DAR' })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('[name="batch_id"]')))
  })

  it('remembers the tab in the URL with a shallow write (basic clears it)', () => {
    renderForm()
    fireEvent.click(screen.getByRole('tab', { name: 'Deployment' }))
    expect(writeParams).toHaveBeenLastCalledWith(expect.any(Function), { shallow: true })
    const sp = new URLSearchParams('tab=basic&x=1')
    writeParams.mock.lastCall![0](sp)
    expect(sp.get('tab')).toBe('deployment')
    fireEvent.click(screen.getByRole('tab', { name: 'Basic Info' }))
    const sp2 = new URLSearchParams('tab=deployment')
    writeParams.mock.lastCall![0](sp2)
    expect(sp2.has('tab')).toBe(false)
  })

  it('clearing the Part-of picker marks the form unsaved (R11 — no bubbling change event)', () => {
    renderForm(vi.fn(async () => ({})), { defaultValues: { id: 'det-1', name: 'Sub A', client_id: 'globe', parent_detachment_id: 'main-1' } as never, parentName: 'Main' })
    expect(screen.queryByText('Unsaved changes')).toBeNull()
    fireEvent.click(screen.getByTestId('clear-parent_detachment_id'))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  it('the save bar stays visible on the Sub-detachments tab and its slot renders outside the form', () => {
    const { form } = renderForm(vi.fn(async () => ({})), {
      defaultValues: { id: 'det-1', name: 'Main', client_id: 'globe' } as never,
      subDetachmentsSlot: <button type="button">Add sub</button>,
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Sub-detachments' }))
    const slot = screen.getByTestId('sub-detachments-outside-form')
    expect(form.contains(slot)).toBe(false)
    expect(screen.getByTestId('save-bar')).toBeVisible()
    // the bar comes after the slot, so it never sits between the panel's content and the page above it
    expect(slot.compareDocumentPosition(screen.getByTestId('save-bar')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('DetachmentForm — edits made while a save is in flight', () => {
  function deferredAction() {
    let resolve!: (v: { ok: boolean }) => void
    const pending = new Promise<{ ok: boolean }>((r) => { resolve = r })
    return { action: vi.fn(() => pending), resolve }
  }

  it('an edit made while the save is pending stays unsaved after the save succeeds', async () => {
    const { action, resolve } = deferredAction()
    const { form } = renderForm(action as never)
    fireEvent.change(form.querySelector('[name="name"]')!, { target: { value: 'First' } })
    await act(async () => { fireEvent.submit(form) })
    fireEvent.change(form.querySelector('[name="name"]')!, { target: { value: 'Second' } }) // after FormData was captured
    await act(async () => { resolve({ ok: true }) })
    expect(action).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(screen.queryByText(/Saved ✓/)).toBeNull()
  })

  it('a programmatic edit (no change event) made while the save is pending also stays unsaved', async () => {
    const { action, resolve } = deferredAction()
    const { form } = renderForm(action as never, { defaultValues: { id: 'det-1', name: 'Sub A', client_id: 'globe', parent_detachment_id: 'main-1' } as never, parentName: 'Main' })
    fireEvent.change(form.querySelector('[name="name"]')!, { target: { value: 'First' } })
    await act(async () => { fireEvent.submit(form) })
    fireEvent.click(screen.getByTestId('clear-parent_detachment_id'))
    await act(async () => { resolve({ ok: true }) })
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(screen.queryByText(/Saved ✓/)).toBeNull()
  })

  it('with no edit after submit, the save clears the unsaved flag and says Saved', async () => {
    const { action, resolve } = deferredAction()
    const { form } = renderForm(action as never)
    fireEvent.change(form.querySelector('[name="name"]')!, { target: { value: 'First' } })
    await act(async () => { fireEvent.submit(form) })
    await act(async () => { resolve({ ok: true }) })
    await waitFor(() => expect(screen.getByText(/Saved ✓/)).toBeInTheDocument())
    expect(screen.queryByText('Unsaved changes')).toBeNull()
  })
})

describe('Add Detachment — the two required tabs', () => {
  // Everything else the browser requires is filled, so only the two tabs can block Save.
  const filled = { name: 'Synthetic Post', city: 'Taytay', batch_id: 'b1' }
  const selectedTab = () => screen.getByRole('tab', { selected: true }).id
  const box = (form: HTMLFormElement, name: string) => form.querySelector(`[name="${name}"]`) as HTMLInputElement
  const save = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save Detachment' })) }) }

  it('Save jumps to each empty tab in turn (also before the people list has loaded), then posts both', async () => {
    // Failure caught: a detachment saved with no manhours line or supervisor, or a Save that does nothing visible.
    let loaded: (v: unknown) => void = () => {}
    loadPeople.mockReturnValue(new Promise((resolve) => { loaded = resolve }))
    const action = vi.fn(async (..._a: unknown[]) => ({}))
    const { form } = renderForm(action, { defaultValues: filled, batches: [{ id: 'b1', batch_number: 1 }] })

    await save()
    expect(selectedTab()).toBe('tab-manhours')
    fireEvent.change(box(form, 'first_line_start_date'), { target: { value: '2026-10-14' } })
    fireEvent.change(box(form, 'first_line_mon_ds_count'), { target: { value: '1' } })
    await save()
    expect(selectedTab()).toBe('tab-supervisors')
    expect(action).not.toHaveBeenCalled()

    await act(async () => { loaded({ today: '2026-10-14', supervisors: [{ id: 'sa-1', full_name: 'Synthetic Assistant', employee_type: 'sa' }] }) })
    expect(screen.queryByRole('button', { name: '+ Promote a guard' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '— Select —' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Synthetic Assistant (SA)' }))
    await save()
    expect(action).toHaveBeenCalledTimes(1)
    const fd = action.mock.calls[0][1] as FormData
    expect(fd.getAll('supervisor_positions')).toEqual(['Security Assistant'])
    expect(fd.get('first_line_mon_ds_count')).toBe('1')
  })

  it('drops an auto-filled SA position when a non-SA replaces the person, but keeps a chosen one', async () => {
    // Failure caught: an ordinary supervisor saved as Security Assistant without anyone choosing it.
    loadPeople.mockResolvedValue({ today: '2026-10-14', supervisors: [
      { id: 'sa-1', full_name: 'Synthetic Assistant', employee_type: 'sa' },
      { id: 'sup-1', full_name: 'Synthetic Supervisor', employee_type: 'supervisor' },
    ] })
    const { form } = renderForm()
    fireEvent.click(screen.getByRole('tab', { name: /Supervisors/ }))
    const pick = async (from: string, to: string) => {
      fireEvent.click(await screen.findByRole('button', { name: from }))
      fireEvent.click(screen.getAllByRole('button', { name: to }).at(-1)!)
    }
    const position = () => box(form, 'supervisor_positions').value

    await pick('— Select —', 'Synthetic Assistant (SA)')
    expect(position()).toBe('Security Assistant')
    await pick('Synthetic Assistant (SA)', 'Synthetic Supervisor')
    expect(position()).toBe('')

    fireEvent.change(screen.getByRole('combobox', { name: 'Position' }), { target: { value: 'Supervisor' } })
    await pick('Synthetic Supervisor', 'Synthetic Assistant (SA)')
    await pick('Synthetic Assistant (SA)', 'Synthetic Supervisor')
    expect(position()).toBe('Supervisor')
  })

  it("does not carry one person's Start Date to the next, but keeps a typed one", async () => {
    // Failure caught: A's Start Date saved on B's profile, which every store shares.
    loadPeople.mockResolvedValue({ today: '2026-10-14', supervisors: [
      { id: 'sup-a', full_name: 'Synthetic Alpha', employee_type: 'supervisor', start_date: '2019-03-01' },
      { id: 'sup-b', full_name: 'Synthetic Bravo', employee_type: 'supervisor', start_date: null },
      { id: 'sup-c', full_name: 'Synthetic Charlie', employee_type: 'supervisor', start_date: null },
    ] })
    const { form } = renderForm()
    fireEvent.click(screen.getByRole('tab', { name: /Supervisors/ }))
    const pick = async (from: string, to: string) => {
      fireEvent.click(await screen.findByRole('button', { name: from }))
      fireEvent.click(screen.getAllByRole('button', { name: to }).at(-1)!)
    }
    const posted = () => box(form, 'supervisor_start_dates').value

    await pick('— Select —', 'Synthetic Alpha')
    expect(posted()).toBe('2019-03-01')
    await pick('Synthetic Alpha', 'Synthetic Bravo')
    expect(posted()).toBe('2026-10-14')

    fireEvent.change(form.querySelector('tbody input[type="date"]')!, { target: { value: '2025-05-05' } })
    await pick('Synthetic Bravo', 'Synthetic Charlie')
    expect(posted()).toBe('2025-05-05')
  })

  it("the line's start date follows Basic Info until it is edited, and an inquiry prefills the day counts", () => {
    const { form } = renderForm(undefined, { idofSeedNumGuards: 6 })
    expect([box(form, 'first_line_sun_ds_count').value, box(form, 'first_line_sun_ns_count').value]).toEqual(['6', '0'])
    fireEvent.change(box(form, 'start_date'), { target: { value: '2026-10-01' } })
    expect(box(form, 'first_line_start_date').value).toBe('2026-10-01')
    fireEvent.change(box(form, 'first_line_start_date'), { target: { value: '2026-10-05' } })
    fireEvent.change(box(form, 'start_date'), { target: { value: '2026-10-02' } })
    expect(box(form, 'first_line_start_date').value).toBe('2026-10-05')
  })
})
