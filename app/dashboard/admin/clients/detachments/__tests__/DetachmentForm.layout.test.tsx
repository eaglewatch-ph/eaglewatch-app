import { describe, expect, it, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { MISSING_RECIPIENTS_NUDGE } from '@/lib/detachments/remediation'
import { REMEDIATION_FIELD_TAB } from '@/lib/detachments/remediation-targets'
import { createNudgeText } from '../new/create-nudge'
import { focusFormFieldByName } from '@/lib/detachments/focus-field'

const nav = vi.hoisted(() => ({ query: '' }))
const loadDefaults = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/admin/clients/companies/requirements/load-actions', () => ({ loadRequirementDefaults: loadDefaults }))
// The real picker writes through a popover; here the company is a plain select that reports the change the same way.
vi.mock('@/components/clients/ClientPicker', () => ({
  default: (p: { name: string; clients: { id: string; name: string }[]; defaultValue: string; onChange: (id: string) => void }) => (
    <select aria-label="Company" name={p.name} defaultValue={p.defaultValue} onChange={(e) => p.onChange(e.target.value)}>
      <option value="">None</option>
      {p.clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  ),
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: Record<string, unknown>) => (
    <input type="hidden" name={p.name as string} defaultValue={(p.defaultValue as string) ?? ''} data-disabled={String(!!p.disabled)} />
  ),
}))

import DetachmentForm, { FORM_ID } from '../DetachmentForm'
import { changedRequirementUnits, type RequirementValues } from '@/lib/client-requirements/fields'
import { readOpenedRequirements, readRequirementValues } from '@/lib/client-requirements/parse'
import type { DetachmentFormState } from '@/lib/detachments/lifecycle-form'
import { OPENED_VALUES_FIELD } from '@/lib/detachments/opened-values'

const NO_PERMS = { canAdd: false, canManage: false }
function renderForm(over: Partial<React.ComponentProps<typeof DetachmentForm>> = {}) {
  const utils = render(
    <DetachmentForm
      action={vi.fn(async () => ({}))}
      clients={[{ id: 'globe', name: 'Globe Telecom' }]}
      batches={[{ id: 'b1', batch_number: 1 }]}
      cityOptions={[]} cityPerms={NO_PERMS} cityDegraded={false}
      uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false}
      userId="user-1"
      {...over}
    />,
  )
  const form = utils.container.querySelector(`form#${FORM_ID}`) as HTMLFormElement
  return { ...utils, form }
}
const panelOf = (container: HTMLElement, name: string) =>
  container.querySelector(`[name="${name}"]`)?.closest('[data-tab-panel]')?.getAttribute('data-tab-panel')

beforeEach(() => { loadDefaults.mockReset().mockResolvedValue({ ok: true, values: null }) })
afterEach(() => { cleanup(); nav.query = '' })

describe('DetachmentForm — layout', () => {
  it('follows a same-page link that names another tab, and stays put when the URL drops it', () => {
    nav.query = 'tab=dar'
    const props = { action: vi.fn(async () => ({})), clients: [], batches: [], cityOptions: [], cityPerms: NO_PERMS,
      cityDegraded: false, uniformTypeOptions: [], uniformTypePerms: NO_PERMS, uniformTypeDegraded: false, userId: 'user-1' }
    const { rerender } = render(<DetachmentForm {...props} />)
    const selected = () => screen.getByRole('tab', { selected: true }).id
    expect(selected()).toBe('tab-dar')
    nav.query = 'tab=supervisors'
    rerender(<DetachmentForm {...props} />)
    expect(selected()).toBe('tab-supervisors')
    nav.query = ''
    rerender(<DetachmentForm {...props} />)
    expect(selected()).toBe('tab-supervisors')
  })

  it('keeps every deep-linked tab id; renamed labels', () => {
    renderForm()
    const ids = screen.getAllByRole('tab').map((t) => t.id)
    for (const id of ['basic', 'manhours', 'dar', 'supervisors', 'requirements', 'deployment', 'dmc-billing']) {
      expect(ids).toContain(`tab-${id}`)
    }
    expect(screen.getByRole('tab', { name: 'Timekeeping & DAR' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Documents & Billing' })).toBeInTheDocument()
  })

  it('every tab body is a tabpanel wired to its tab button', () => {
    const { container } = renderForm()
    for (const id of ['basic', 'manhours', 'dar', 'supervisors', 'requirements', 'deployment', 'dmc-billing']) {
      const panel = container.querySelector(`#panel-${id}`)
      expect(panel).toHaveAttribute('role', 'tabpanel')
      expect(panel).toHaveAttribute('aria-labelledby', `tab-${id}`)
      expect(panel).toHaveAttribute('data-tab-panel', id)
    }
  })

  it.each([
    ['ddo_email_paused', 'dmc-billing'], ['ddo_auto_email_enabled', 'dmc-billing'], ['ddo_email_day', 'dmc-billing'],
    ['ddo_shift_hours', 'dmc-billing'], ['dmc_signatory_name', 'dmc-billing'], ['reliever_ratio', 'manhours'],
    ['min_years_experience', 'requirements'], ['batch_id', 'dar'], ['shift_cutoff_time', 'dar'],
    ['primary_contact', 'basic'], ['client_email_recipients', 'basic'],
    ['name', 'basic'], ['area', 'basic'], ['ojt_days', 'requirements'], ['remarks', 'deployment'],
  ])('%s lives on the %s tab', (name, tab) => {
    const { container } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } })
    expect(panelOf(container, name)).toBe(tab)
  })

  it('Add Detachment keeps the day-off with the form', () => {
    const { container } = renderForm()
    expect(panelOf(container, 'supervisor_day_off')).toBe('supervisors')
  })

  // Failure caught: the tab's own controls posting with Save Detachment, or Enter in one of them submitting the whole form.
  it('on a saved detachment the Supervisors tab is outside the form, which posts no day-off', () => {
    const { form } = renderForm({
      defaultValues: { id: 'det-1', client_id: 'globe' }, supervisorsTabSlot: <input name="tab_field" defaultValue="x" data-testid="tab-slot" />,
    })
    const slot = screen.getByTestId('tab-slot')
    expect(form.contains(slot)).toBe(false)
    expect(new FormData(form).get('supervisor_day_off')).toBeNull()
    expect(form.querySelector('input[name="supervisor_day_off"]')).toBeNull()
    expect(slot.closest('[data-tab-panel]')).toHaveClass('hidden')
    fireEvent.click(screen.getByRole('tab', { name: /Supervisors/ }))
    expect(slot.closest('[data-tab-panel]')).not.toHaveClass('hidden')
  })

  it('every form-kind remediation field lives on the tab REMEDIATION_FIELD_TAB names (the jump list opens it)', () => {
    // end_date only renders for a terminated detachment.
    const { container } = renderForm({
      defaultValues: { id: 'det-1', client_id: 'globe', status: 'terminated', end_date: '2026-09-01' } as never,
    })
    const formKeys = Object.entries(REMEDIATION_FIELD_TAB).filter(([, tab]) => tab !== null)
    expect(formKeys.length).toBeGreaterThan(0)
    for (const [key, tab] of formKeys) {
      expect(container.querySelector(`[name="${key}"]`), `field ${key} is rendered`).not.toBeNull()
      expect(panelOf(container, key), `field ${key}`).toBe(tab)
    }
  })

  it('every moved field still posts with the form while another tab is shown', () => {
    const { form } = renderForm({
      defaultValues: {
        id: 'det-1', client_id: 'globe', reliever_ratio: '4:1', min_years_experience: 2, shift_cutoff_time: '06:00',
        batch_id: 'b1', primary_contact: 'Front desk', supervisor_day_off: ['monday'], ddo_email_paused: true,
        parent_detachment_id: 'main-1',
      } as never,
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Deployment' }))
    const fd = new FormData(form)
    expect(fd.get('reliever_ratio')).toBe('4:1')
    expect(fd.get('min_years_experience')).toBe('2')
    expect(fd.get('shift_cutoff_time')).toBe('06:00')
    expect(fd.get('batch_id')).toBe('b1')
    expect(fd.get('primary_contact')).toBe('Front desk')
    expect(fd.getAll('supervisor_day_off')).toEqual([]) // saved on its own, on the Supervisors tab
    expect(fd.get('ddo_email_paused')).toBe('pause')
    // The grouping fields moved to the Sub-detachments tab: a missing parent would read as "unlink" on save.
    expect(fd.get('parent_detachment_id')).toBe('main-1')
  })

  it('a ticked main-office box still posts while another tab is shown', () => {
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', is_main_office: true } })
    fireEvent.click(screen.getByRole('tab', { name: 'Deployment' }))
    expect(new FormData(form).get('is_main_office')).toBe('on')
  })

  it('Basic Info is three titled cards', () => {
    renderForm()
    for (const h of ['Identity', 'Location & contact', 'Photo & map']) {
      expect(screen.getByRole('heading', { name: h })).toBeInTheDocument()
    }
  })

  it('the "Add recipients" button opens Basic Info, where the recipients field now lives', () => {
    renderForm({ defaultValues: { id: 'det-1' }, initialWarning: MISSING_RECIPIENTS_NUDGE })
    fireEvent.click(screen.getByRole('tab', { name: 'Deployment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add recipients' }))
    expect(screen.getByRole('tab', { name: 'Basic Info' })).toHaveAttribute('aria-selected', 'true')
  })

  it('supervisor day-off ticks are 44 px pills (phone tap targets)', () => {
    const { container } = renderForm()
    const label = container.querySelector('input[name="supervisor_day_off"]')!.closest('label')!
    expect(label.className).toMatch(/rounded-full/)
    expect(label.className).toMatch(/min-w-\[44px\]/)
  })

  it('explains the two education settings', () => {
    renderForm()
    expect(screen.getByText(/Used to screen applicants for this site/)).toBeInTheDocument()
    expect(screen.getByText(/Kept on the detachment record only/)).toBeInTheDocument()
  })
})

describe('DetachmentForm — Sub-detachments tab', () => {
  it('sits right after Basic Info and carries the sub count on a main', () => {
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' }, subCount: 5 })
    const ids = screen.getAllByRole('tab').map((t) => t.id)
    expect(ids.slice(0, 2)).toEqual(['tab-basic', 'tab-sub-detachments'])
    expect(screen.getByRole('tab', { name: 'Sub-detachments (5)' })).toBeInTheDocument()
  })

  it('Part-of and the main-office tick live in that tab and STILL post while Basic Info is shown (no silent unlink)', () => {
    const { form, container } = renderForm({
      defaultValues: { id: 'det-1', client_id: 'globe', parent_detachment_id: 'main-1' }, parentName: 'Main One',
    })
    expect(panelOf(container, 'parent_detachment_id')).toBe('sub-detachments')
    expect(panelOf(container, 'is_main_office')).toBe('sub-detachments')
    expect(screen.getByRole('tab', { name: 'Basic Info' })).toHaveAttribute('aria-selected', 'true')
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-1')
  })

  it('a sub says which main it is pooled with, and its Part-of picker stays editable', () => {
    const { container } = renderForm({
      defaultValues: { id: 'det-1', client_id: 'globe', parent_detachment_id: 'main-1' }, parentName: 'Main One',
    })
    expect(screen.getByRole('link', { name: 'Main One' })).toHaveAttribute(
      'href', '/dashboard/admin/clients/detachments/main-1?tab=sub-detachments',
    )
    expect(container.querySelector('[name="parent_detachment_id"]')).toHaveAttribute('data-disabled', 'false')
  })

  it('the main office says it is never grouped', () => {
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', is_main_office: true } })
    expect(screen.getByText('The Eaglewatch main office is never grouped.')).toBeInTheDocument()
  })

  it('a new detachment is told to save first', () => {
    renderForm()
    expect(screen.getByText('Save the detachment first, then add sub-detachments here.')).toBeInTheDocument()
  })

  it('the slot renders OUTSIDE the form element and shows only on its tab', () => {
    const { form } = renderForm({
      defaultValues: { id: 'det-1', client_id: 'globe' },
      subDetachmentsSlot: <input name="sub_pick" defaultValue="x" data-testid="slot-input" />,
    })
    const wrapper = screen.getByTestId('sub-detachments-outside-form')
    expect(form.contains(wrapper)).toBe(false)
    expect(new FormData(form).get('sub_pick')).toBeNull()
    expect(wrapper).toHaveClass('hidden')
    fireEvent.click(screen.getByRole('tab', { name: 'Sub-detachments' }))
    expect(wrapper).not.toHaveClass('hidden')
  })
})

describe('DetachmentForm — Supervisors tab count', () => {
  it('shows the number of assigned supervisors on the tab label', () => {
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' }, supervisorCount: 3 })
    expect(screen.getByRole('tab', { name: 'Supervisors (3)' })).toBeInTheDocument()
  })
  it('zero assigned still shows (0); the create form (no prop) shows none', () => {
    const { unmount } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' }, supervisorCount: 0 })
    expect(screen.getByRole('tab', { name: 'Supervisors (0)' })).toBeInTheDocument()
    unmount()
    const { form } = renderForm()
    // A terminated store needs no supervisor, so its create form carries no "Required" mark on the tab.
    fireEvent.change(form.querySelector('[name="status"]')!, { target: { value: 'terminated' } })
    expect(screen.getByRole('tab', { name: 'Supervisors' })).toBeInTheDocument()
  })
  it('a "did not save" warning offers no "Add recipients" button, and names every failed step', () => {
    // Failure caught: the new page's partial-save warning sent the admin to the email fields, or named only one step.
    renderForm({ defaultValues: { id: 'det-1' }, initialWarning: createNudgeText('idof_line,supervisors') })
    expect(screen.getByRole('status')).toHaveTextContent('authorized manhours line')
    expect(screen.getByRole('status')).toHaveTextContent('Supervisors tab')
    expect(screen.queryByRole('button', { name: 'Add recipients' })).toBeNull()
  })
  it('ignores a repeated ?nudge=, which arrives as an array', () => {
    // Failure caught: a hand-edited URL threw while rendering the whole detachment page.
    expect(createNudgeText(['idof_line', 'supervisors'])).toBeUndefined()
  })
  it('the tab id stays "supervisors" (deep links) and the Sub-detachments count is unaffected', () => {
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' }, supervisorCount: 2, subCount: 5 })
    expect(screen.getByRole('tab', { name: 'Supervisors (2)' }).id).toBe('tab-supervisors')
    expect(screen.getByRole('tab', { name: 'Sub-detachments (5)' })).toBeInTheDocument()
  })
})

const asks = (over: Partial<RequirementValues> = {}): RequirementValues => ({ ...readRequirementValues(() => null), ...over })
const byClient: Record<string, RequirementValues> = {
  globe: asks({ ojt_days: 3, height_req: "5'4", additional_req: 'Drug test', lady_guard_required: true, lg_height_req: "5'3", ppe_exposed: true }),
  acme: asks({ ojt_days: 7 }),
}
const answerByClient = () => loadDefaults.mockImplementation(async (id: string) => ({ ok: true, values: byClient[id] }))
const group = (name: string) => screen.getByRole('group', { name: `${name} requirement` })
const input = (container: HTMLElement, name: string) => container.querySelector(`input[name="${name}"]:not([type="hidden"])`) as HTMLInputElement

// Kept above the client-requirements tests: one of them leaves an action unanswered, which holds back every later transition.
describe('DetachmentForm — what the form opened with (#675)', () => {
  const opened = (fd: FormData) => JSON.parse(String(fd.get(OPENED_VALUES_FIELD))) as Record<string, string>
  const input = (c: HTMLElement, name: string) => c.querySelector(`[name="${name}"]`) as HTMLInputElement
  const stored = { id: 'det-1', client_id: 'globe', name: 'Site A', remarks: 'first', address_2: null }
  const clients = [{ id: 'globe', name: 'Globe Telecom' }, { id: 'acme', name: 'Acme Test Co' }]

  // Failure caught: the opened-with value not moving after a save, so changing a field back reads as untouched and is lost.
  it('after a save, a change back to the first value is still sent as a change; untouched fields stay unchanged', async () => {
    const posted: FormData[] = []
    const action = vi.fn(async (_: DetachmentFormState, fd: FormData): Promise<DetachmentFormState> => {
      posted.push(fd)
      return posted.length === 1 ? { ok: true, saved: ['remarks'] } : { error: 'nothing was saved' }
    })
    const { form, container } = renderForm({ action, clients, defaultValues: stored as never })
    fireEvent.change(input(container, 'remarks'), { target: { value: 'second' } })
    await act(async () => { fireEvent.submit(form) })
    fireEvent.change(input(container, 'remarks'), { target: { value: 'first' } })
    await act(async () => { fireEvent.submit(form) })
    await act(async () => { fireEvent.submit(form) })
    expect(opened(posted[0]).remarks).toBe('first')
    expect([opened(posted[1]).remarks, posted[1].get('remarks')]).toEqual(['second', 'first'])
    // A response that names nothing saved leaves the baseline where it was.
    expect(opened(posted[2]).remarks).toBe('second')
    expect([opened(posted[2]).name, posted[2].get('name')]).toEqual(['Site A', 'Site A'])
  })

  // Failure caught: the page re-rendering with someone else's newer row under the open form, and a control and its
  // opened-with value parting ways (an untouched field then posts as a change).
  it('when the page brings a newer row, every untouched field still matches what it is compared with', () => {
    const props = { action: vi.fn(async () => ({})), clients, batches: [], cityOptions: [], cityPerms: NO_PERMS,
      cityDegraded: false, uniformTypeOptions: [], uniformTypePerms: NO_PERMS, uniformTypeDegraded: false, userId: 'user-1' }
    const newer = { ...stored, client_id: 'acme', area: 'Luzon', address_2: 'Added by someone else', parent_detachment_id: 'main-1', contact_number: '09000000002' }
    const { container, rerender } = render(<DetachmentForm {...props} defaultValues={stored as never} />)
    rerender(<DetachmentForm {...props} defaultValues={newer as never} />)
    const fd = new FormData(container.querySelector(`form#${FORM_ID}`) as HTMLFormElement)
    for (const field of ['client_id', 'area', 'parent_detachment_id', 'address_2', 'contact_number', 'remarks']) {
      expect([field, fd.get(field)]).toEqual([field, opened(fd)[field]])
    }
    // Company, Area and "Part of" show the new row, so they are compared with it.
    expect([fd.get('client_id'), fd.get('area'), fd.get('parent_detachment_id')]).toEqual(['acme', 'Luzon', 'main-1'])
    // Nobody here changed the Area: "Part of" must not ask for it to be saved first.
    expect(input(container, 'parent_detachment_id').dataset.disabled).toBe('false')
  })

  // Failure caught: a newer row replacing the Area or Company just chosen here, so the save silently drops the choice; and,
  // once saved, the form still treating it as unsaved, so later rows are ignored and "Part of" stays locked.
  it('an unsaved Area and Company outlive a newer row; once saved they follow rows again', async () => {
    const posted: FormData[] = []
    const action = vi.fn(async (_: DetachmentFormState, fd: FormData): Promise<DetachmentFormState> => {
      posted.push(fd)
      return { ok: true, saved: ['area', 'client_id'] }
    })
    const props = { action, clients: [...clients, { id: 'zed', name: 'Zed Test Co' }], batches: [], cityOptions: [], cityPerms: NO_PERMS,
      cityDegraded: false, uniformTypeOptions: [], uniformTypePerms: NO_PERMS, uniformTypeDegraded: false, userId: 'user-1' }
    const { container, rerender } = render(<DetachmentForm {...props} defaultValues={stored as never} />)
    const form = container.querySelector(`form#${FORM_ID}`) as HTMLFormElement
    const row = (over: object) => rerender(<DetachmentForm {...props} defaultValues={{ ...stored, ...over } as never} />)
    const shown = () => [input(container, 'area').value, input(container, 'client_id').value]
    fireEvent.change(input(container, 'area'), { target: { value: 'Luzon' } })
    fireEvent.change(screen.getByLabelText('Company'), { target: { value: 'acme' } })
    row({ area: 'Visayas', client_id: 'zed' })
    await act(async () => { fireEvent.submit(form) })
    expect(shown()).toEqual(['Luzon', 'acme'])
    expect([posted[0].get('area'), posted[0].get('client_id')]).toEqual(['Luzon', 'acme'])
    expect([opened(posted[0]).area, opened(posted[0]).client_id]).toEqual(['Visayas', 'zed'])
    row({ area: 'Luzon', client_id: 'acme' })
    expect(input(container, 'parent_detachment_id').dataset.disabled).toBe('false')
    row({ area: 'Mindanao', client_id: 'globe' })
    expect(shown()).toEqual(['Mindanao', 'globe'])
    await act(async () => { fireEvent.submit(form) })
    expect([opened(posted[1]).area, opened(posted[1]).client_id]).toEqual(['Mindanao', 'globe'])
  })

  // Failure caught: choosing the first value again after a newer row read as untouched, so the row's value stayed stored
  // while the form reported success.
  it('after a newer row, choosing the opened Area and Company again is still sent as a change', () => {
    const props = { action: vi.fn(async () => ({})), clients: [...clients, { id: 'zed', name: 'Zed Test Co' }], batches: [], cityOptions: [],
      cityPerms: NO_PERMS, cityDegraded: false, uniformTypeOptions: [], uniformTypePerms: NO_PERMS, uniformTypeDegraded: false, userId: 'user-1' }
    const { container, rerender } = render(<DetachmentForm {...props} defaultValues={stored as never} />)
    const choose = (area: string, company: string) => {
      fireEvent.change(input(container, 'area'), { target: { value: area } })
      fireEvent.change(screen.getByLabelText('Company'), { target: { value: company } })
    }
    choose('Luzon', 'acme')
    rerender(<DetachmentForm {...props} defaultValues={{ ...stored, area: 'Visayas', client_id: 'zed' } as never} />)
    choose('NCR', 'globe')
    const fd = new FormData(container.querySelector(`form#${FORM_ID}`) as HTMLFormElement)
    expect([fd.get('area'), fd.get('client_id')]).toEqual(['NCR', 'globe'])
    expect([opened(fd).area, opened(fd).client_id]).toEqual(['Visayas', 'zed'])
  })

  // Failure caught: someone else assigning a batch under the open form, whose blank selector then turns required and
  // blocks every save.
  it('a batch assigned by someone else leaves the blank selector optional', () => {
    const props = { action: vi.fn(async () => ({})), clients, batches: [{ id: 'b1', batch_number: 1 }], cityOptions: [], cityPerms: NO_PERMS,
      cityDegraded: false, uniformTypeOptions: [], uniformTypePerms: NO_PERMS, uniformTypeDegraded: false, userId: 'user-1' }
    const { container, rerender } = render(<DetachmentForm {...props} defaultValues={stored as never} />)
    rerender(<DetachmentForm {...props} defaultValues={{ ...stored, batch_id: 'b1' } as never} />)
    expect([input(container, 'batch_id').value, input(container, 'batch_id').required]).toEqual(['', false])
  })

  // Failure caught: the form not remembering the photo it saved, so the next save sends it as a new one.
  it('a saved photo becomes part of what the form is compared with', async () => {
    const posted: FormData[] = []
    const action = vi.fn(async (_: DetachmentFormState, fd: FormData): Promise<DetachmentFormState> => {
      posted.push(fd)
      return { ok: true, saved: ['photo_url'] }
    })
    const { form, container } = renderForm({ action, clients, defaultValues: stored as never })
    const url = 'https://example.com/first.jpg'
    // The uploader puts its finished URL in this hidden input and keeps it there after the save.
    input(container, 'photo_url').value = url
    await act(async () => { fireEvent.submit(form) })
    input(container, 'photo_url').value = url
    await act(async () => { fireEvent.submit(form) })
    expect(posted.map((fd) => [fd.get('photo_url'), opened(fd).photo_url])).toEqual([[url, ''], [url, url]])
  })
})

/** The admin returns to this tab, e.g. from the company's requirements editor. */
const comeBack = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
/** Holds the next defaults read open; call the result to answer it. */
const holdNextRead = () => {
  let answer: (values: RequirementValues) => void = () => {}
  loadDefaults.mockImplementationOnce(() => new Promise((resolve) => { answer = (values) => resolve({ ok: true, values }) }))
  return (values: RequirementValues) => act(async () => { answer(values) })
}

describe('DetachmentForm — client requirements tab', () => {
  // Failure caught: a follower saved with a copy of the client's value, so a later change of the client's default no longer reaches it.
  it('a following field submits blank, after the defaults load and after the Company changes', async () => {
    answerByClient()
    const { form, container } = renderForm({
      clients: [{ id: 'globe', name: 'Globe Telecom' }, { id: 'acme', name: 'Acme Test Co' }],
      defaultValues: { id: 'det-1', client_id: 'globe' } as never,
    })
    await waitFor(() => expect(within(group('OJT days')).getByText('Same as client')).toBeInTheDocument())
    const blank = () => {
      const fd = new FormData(form)
      expect([fd.get('ojt_days'), fd.get('height_req'), fd.get('additional_req'), fd.get('lady_guard_required'), fd.get('ppe_exposed')])
        .toEqual(['', '', '', '', ''])
      expect(fd.get('lg_height_req')).toBeNull()
    }
    blank()
    expect(screen.getByRole('option', { name: 'Same as client (Yes, height 5\'3)' })).toBeInTheDocument()
    // A jump to the field still finds it.
    expect(focusFormFieldByName('ojt_days', container)).toBe(true)

    fireEvent.change(screen.getByLabelText('Company'), { target: { value: 'acme' } })
    await waitFor(() => expect(within(group('OJT days')).getByText('7')).toBeInTheDocument())
    expect(screen.getByText('Fields marked Same as client now follow Acme Test Co.')).toBeInTheDocument()
    blank()
    expect(screen.getByRole('link', { name: "Open Acme Test Co's requirements" }))
      .toHaveAttribute('href', '/dashboard/admin/clients/companies/requirements?client=acme')
  })

  // Failure caught: "Use client's" leaving the old own value in the post.
  it('"Use client\'s" submits blank', async () => {
    answerByClient()
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', ojt_days: 5 } as never })
    const ojt = () => within(group('OJT days'))
    await waitFor(() => expect(ojt().getByRole('button', { name: "Use client's" })).toBeInTheDocument())
    expect(ojt().getByText('Only this detachment')).toBeInTheDocument()
    fireEvent.click(ojt().getByRole('button', { name: "Use client's" }))
    expect(new FormData(form).get('ojt_days')).toBe('')
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  // Failure caught: the baseline not moving after a save, so changing a value back was read as "untouched" and stayed at the first edit.
  it('3 -> 5 -> 3 in one open form posts the second change against the saved 5', async () => {
    const posted: FormData[] = []
    const action = vi.fn(async (_: DetachmentFormState, fd: FormData): Promise<DetachmentFormState> => {
      posted.push(fd)
      return { ok: true, requirements: readRequirementValues((c) => fd.get(c)) }
    })
    const { form, container } = renderForm({ action, defaultValues: { id: 'det-1', client_id: 'globe', ojt_days: 3 } as never })
    for (const value of ['5', '3']) {
      fireEvent.change(input(container, 'ojt_days'), { target: { value } })
      await act(async () => { fireEvent.submit(form) })
    }
    const second = posted[1]
    expect(readOpenedRequirements(second)!.ojt_days).toBe(5)
    expect(second.get('ojt_days')).toBe('3')
    expect(changedRequirementUnits(readOpenedRequirements(second)!, readRequirementValues((c) => second.get(c)))).toEqual(['ojt_days'])
  })

  // Failure caught: the form keeping a value another editor had switched to follow and writing it back on the next save, or a save's
  // reply wiping what was typed while it was pending.
  it('an untouched field takes what a save found stored; typing done meanwhile is kept', async () => {
    let answer: (r: DetachmentFormState) => void = () => {}
    const posted: FormData[] = []
    const action = vi.fn((_: DetachmentFormState, fd: FormData) => {
      posted.push(fd)
      return new Promise<DetachmentFormState>((resolve) => { answer = resolve })
    })
    const { form, container } = renderForm({
      action, defaultValues: { id: 'det-1', client_id: 'globe', ojt_days: 3, height_req: "5'2" } as never,
    })
    await act(async () => { fireEvent.submit(form) })
    fireEvent.change(input(container, 'height_req'), { target: { value: "5'6" } })
    await act(async () => { answer({ ok: true, requirements: asks({ height_req: "5'2" }) }) })
    await act(async () => { fireEvent.submit(form) })
    const next = posted[1]
    expect([next.get('ojt_days'), next.get('height_req')]).toEqual(['', "5'6"])
    expect(changedRequirementUnits(readOpenedRequirements(next)!, readRequirementValues((c) => next.get(c)))).toEqual(['height_req'])
  })

  // Failure caught: a height posted (and shown) under a lady-guard No.
  it('Height (LG) shows only on Yes, and a No posts none', () => {
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', lady_guard_required: true, lg_height_req: "5'3" } as never })
    expect(screen.getByLabelText('Height (LG)')).toHaveValue("5'3")
    fireEvent.change(screen.getByLabelText('Lady guard'), { target: { value: 'false' } })
    expect(screen.queryByLabelText('Height (LG)')).toBeNull()
    expect(new FormData(form).get('lg_height_req')).toBeNull()
  })

  // Failure caught: a failed defaults read shown as "the client asks nothing", or locking the site's own values.
  it('a failed load says so with Retry, and own values stay editable', async () => {
    loadDefaults.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, values: byClient.globe })
    const { container } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', ojt_days: 5 } as never })
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the client's requirements"))
    fireEvent.change(input(container, 'ojt_days'), { target: { value: '6' } })
    expect(input(container, 'ojt_days')).toHaveValue(6)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(within(group('OJT days')).getByText('Client: 3')).toBeInTheDocument()
  })

  it('PPE and OJT allowance stay "not set" until chosen; final interviewer and the relabelled additional field post', () => {
    const { form } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', final_interview_by: 'Client', additional_req: 'Supervisor', ojt_allowance: false } as never })
    const fd = new FormData(form)
    expect(fd.get('ppe_exposed')).toBe('')
    expect(fd.get('ojt_allowance')).toBe('false')
    expect(fd.get('final_interview_by')).toBe('Client')
    expect(screen.getByLabelText('Additional requirements interview')).toHaveValue('Supervisor')
  })

  // Failure caught: the company's old value staying (and being copied) after it was changed in the other tab, or the re-read
  // blanking the following fields while it is pending, or wiping what was typed for this detachment.
  it('back on the page, the new company value replaces the old one, which stays up meanwhile', async () => {
    answerByClient()
    const { container } = renderForm({ defaultValues: { id: 'det-1', client_id: 'globe', height_req: "5'2" } as never })
    await waitFor(() => expect(within(group('OJT days')).getByText('3')).toBeInTheDocument())
    fireEvent.change(input(container, 'height_req'), { target: { value: "5'6" } })
    const answer = holdNextRead()
    await comeBack()
    expect(loadDefaults).toHaveBeenCalledTimes(2)
    expect(within(group('OJT days')).getByText('3')).toBeInTheDocument()
    expect(input(container, 'ojt_days')).toBeNull()
    await answer(asks({ ojt_days: 9 }))
    expect(within(group('OJT days')).getByText('9')).toBeInTheDocument()
    expect(input(container, 'height_req')).toHaveValue("5'6")
    fireEvent.click(within(group('OJT days')).getByRole('button', { name: 'Change for this detachment' }))
    expect(input(container, 'ojt_days')).toHaveValue(9)
  })

  // Failure caught: a dropped re-read emptying the following fields, or putting an error over values that were fine.
  it('a lost background read keeps the old values and shows no error', async () => {
    loadDefaults.mockResolvedValueOnce({ ok: true, values: byClient.globe })
      .mockResolvedValueOnce({ error: "Couldn't load the client's requirements" })
      .mockRejectedValueOnce(new Error('offline'))
    renderForm({ defaultValues: { id: 'det-1', client_id: 'globe' } as never })
    await waitFor(() => expect(within(group('OJT days')).getByText('3')).toBeInTheDocument())
    await comeBack()
    await comeBack()
    expect(loadDefaults).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(within(group('OJT days')).getByText('3')).toBeInTheDocument()
  })

  // Failure caught: a slow re-read of the company just left replacing the newly chosen company's values.
  it('a background reply for the previous company is not shown', async () => {
    answerByClient()
    renderForm({
      clients: [{ id: 'globe', name: 'Globe Telecom' }, { id: 'acme', name: 'Acme Test Co' }],
      defaultValues: { id: 'det-1', client_id: 'globe' } as never,
    })
    await waitFor(() => expect(within(group('OJT days')).getByText('3')).toBeInTheDocument())
    const answer = holdNextRead()
    await comeBack()
    fireEvent.change(screen.getByLabelText('Company'), { target: { value: 'acme' } })
    await waitFor(() => expect(within(group('OJT days')).getByText('7')).toBeInTheDocument())
    await answer(byClient.globe)
    expect(within(group('OJT days')).getByText('7')).toBeInTheDocument()
  })
})
