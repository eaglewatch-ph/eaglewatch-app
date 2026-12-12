// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.test.tsx
//
// Form-level behaviour of IdofEntryForm beyond the live preview (see
// IdofEntryForm.preview.test.tsx): label links, End Date rules, Today buttons,
// field-level save errors, and the Received-by picker. The REAL EmployeePicker
// is used (only its server search is mocked) so the label <-> picker link and
// the "Me" chip are exercised end to end.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'

// The unsaved-changes guard navigates with the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async () => null),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  getTrainingWarningsForGuards: vi.fn(async () => ({})),
}))

const TODAY = '2026-09-24'

afterEach(() => cleanup())

type FormProps = React.ComponentProps<typeof IdofEntryForm>

function renderForm(overrides: Partial<FormProps> = {}) {
  const action = vi.fn(async () => ({}))
  const utils = render(
    <IdofEntryForm
      action={action}
      detachmentId="det-1"
      detachmentName="Test Site"
      defaultValues={{ start_date: TODAY }}
      livePosts={etonPosts()}
      ledger={[]}
      todayStr={TODAY}
      previewFailed={false}
      userId="user-1"
      {...overrides}
    />,
  )
  return { ...utils, action }
}

const endDate = () => screen.queryByLabelText(/^End Date/) as HTMLInputElement | null

describe('IdofEntryForm — labels', () => {
  it('links every label to its control', () => {
    renderForm()
    for (const name of [
      'Detachment', 'Post Assignment', 'Request Type', 'Post Type', 'Request Date', 'Start Date',
      'Number of Hours', 'IDOF Number', 'IDOF Type', 'Remarks', 'Reported by', 'Reported date',
      'Received by', 'Received date', 'Sent to Accounting', 'Accounting acknowledged',
    ]) {
      expect(screen.getByLabelText(new RegExp(`^${name}`)), name).toBeInTheDocument()
    }
    expect(screen.getByLabelText('Mon day shift')).toHaveAttribute('name', 'mon_ds_count')
    expect(screen.getByLabelText('Sun night shift')).toHaveAttribute('name', 'sun_ns_count')
  })
})

describe('IdofEntryForm — accounting dates', () => {
  it('explains each accounting step with its own hint line', () => {
    renderForm()
    expect(screen.getByText('The day you told Accounting about this IDOF.')).toBeInTheDocument()
    expect(screen.getByText('The day Accounting replied that they received it.')).toBeInTheDocument()
  })

  it('pairs the two accounting inputs on their own row, apart from Received date', () => {
    renderForm()
    const rowOf = (label: RegExp) => screen.getByLabelText(label).parentElement!.parentElement!
    const sent = rowOf(/^Sent to Accounting/)
    const acknowledged = rowOf(/^Accounting acknowledged/)
    const received = rowOf(/^Received date/)
    expect(sent).toBe(acknowledged)
    expect(sent.className).toContain('sm:col-span-2')
    expect(sent).not.toBe(received)
    expect(sent.contains(screen.getByLabelText(/^Received date/))).toBe(false)
    expect(sent.children).toHaveLength(2)
  })
})

describe('IdofEntryForm — End Date rules', () => {
  it('is hidden for a permanent post with no end date', () => {
    renderForm({ defaultValues: { start_date: TODAY, post_type: 'permanent' } })
    expect(endDate()).toBeNull()
  })

  it('is shown and required for a NEW temporary post, and appears when Post Type changes', async () => {
    renderForm()
    expect(endDate()).toBeNull()
    await userEvent.selectOptions(screen.getByLabelText(/^Post Type/), 'temporary')
    const input = endDate()!
    expect(input).toBeInTheDocument()
    expect(input).toBeRequired()
    expect(screen.getByText('End Date *')).toBeInTheDocument()
  })

  it('is shown but NOT required when editing a synthetic-end-date row', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: '2026-12-31', synthetic_end_date: true },
    })
    const input = endDate()!
    expect(input).toBeInTheDocument()
    expect(input).not.toBeRequired()
    expect(input.value).toBe('')
    expect(screen.getByText(/Auto-filled end date: 31 Dec 2026 — leave blank to keep it, or enter the real end date\./)).toBeInTheDocument()
  })

  it('shows the End Date field (no "Add end date") for a permanent synthetic row, naming the auto-filled date', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: '2023-05-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true },
    })
    const input = endDate()!
    expect(input).toBeInTheDocument()
    expect(input.value).toBe('')
    expect(input).not.toBeRequired()
    expect(screen.queryByRole('button', { name: 'Add end date' })).toBeNull()
    expect(screen.getByText('Auto-filled end date: 31 Dec 2023 — leave blank to keep it, or enter the real end date.')).toBeInTheDocument()
  })

  it('makes End Date required once the typed Start Date passes the auto-filled date, and releases it when moved back', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: '2023-05-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true },
    })
    const start = screen.getByLabelText(/^Start Date/) as HTMLInputElement
    expect(endDate()).not.toBeRequired()
    fireEvent.change(start, { target: { value: '2026-09-01' } })
    expect(endDate()).toBeRequired()
    expect(screen.getByText('End Date *')).toBeInTheDocument()
    fireEvent.change(start, { target: { value: '2023-12-31' } })
    expect(endDate()).not.toBeRequired()
    fireEvent.change(start, { target: { value: '2026-09-01' } })
    expect(endDate()).toBeRequired()
  })

  it('is NOT required for a synthetic-end-date row even when the edit turns a permanent post temporary', async () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: '2023-05-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true },
    })
    await userEvent.selectOptions(screen.getByLabelText(/^Post Type/), 'temporary')
    expect(endDate()!).not.toBeRequired()
  })

  it('is shown (not required, with the hint) for a permanent post that has a value', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: TODAY, post_type: 'permanent', end_date: '2026-12-31' },
    })
    const input = endDate()!
    expect(input.value).toBe('2026-12-31')
    expect(input).not.toBeRequired()
    expect(screen.getByText('End Date')).toBeInTheDocument()
    expect(screen.getByText('Only for a permanent post that has ended.')).toBeInTheDocument()
  })
})

describe('IdofEntryForm — End Date reveal and stickiness', () => {
  it('offers "Add end date" for a permanent post with none; clicking it reveals the field and the hint', async () => {
    renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, post_type: 'permanent' } })
    const add = screen.getByRole('button', { name: 'Add end date' })
    expect(add).toHaveAttribute('type', 'button')
    await userEvent.click(add)
    const input = endDate()!
    expect(input).toBeInTheDocument()
    expect(input).not.toBeRequired()
    expect(screen.getByText('Only for a permanent post that has ended.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add end date' })).toBeNull()
    fireEvent.change(input, { target: { value: '2026-12-31' } })
    expect(endDate()!.value).toBe('2026-12-31')
  })

  it('requires the End Date when an EDIT switches a permanent post to Temporary, but not for an originally-temporary row', async () => {
    const { unmount } = renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, post_type: 'permanent' } })
    await userEvent.selectOptions(screen.getByLabelText(/^Post Type/), 'temporary')
    expect(endDate()).toBeRequired()
    expect(screen.getByText('End Date *')).toBeInTheDocument()
    unmount()
    renderForm({ editingId: 'row-2', defaultValues: { start_date: TODAY, post_type: 'temporary' } })
    expect(endDate()).not.toBeRequired()
  })

  it('hides "Add end date" on a report-owned (read-only) row', () => {
    renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, post_type: 'permanent', augmentation_report_id: 'report-1' } })
    expect(screen.queryByRole('button', { name: 'Add end date' })).toBeNull()
  })

  it('has no "Add end date" button once the field is already shown', () => {
    renderForm({ defaultValues: { start_date: TODAY, post_type: 'temporary' } })
    expect(endDate()).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add end date' })).toBeNull()
  })

  it('keeps the field when an existing date is cleared (permanent row)', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: TODAY, post_type: 'permanent', end_date: '2026-12-31' },
    })
    fireEvent.change(endDate()!, { target: { value: '' } })
    expect(endDate()).toBeInTheDocument()
    fireEvent.change(endDate()!, { target: { value: '2027-01-15' } })
    expect(endDate()!.value).toBe('2027-01-15')
  })

  it('keeps the field after switching Temporary back to Permanent', async () => {
    renderForm()
    await userEvent.selectOptions(screen.getByLabelText(/^Post Type/), 'temporary')
    await userEvent.selectOptions(screen.getByLabelText(/^Post Type/), 'permanent')
    expect(endDate()).toBeInTheDocument()
    expect(endDate()).not.toBeRequired()
  })

  it('on edit, requires the end date of a temporary row that has a REAL one', () => {
    renderForm({
      editingId: 'row-1',
      defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: '2026-12-31' },
    })
    expect(endDate()).toBeRequired()
    expect(screen.getByText('End Date *')).toBeInTheDocument()
  })

  it('on edit, does not require it for an originally-null temporary row', () => {
    renderForm({ editingId: 'row-1', defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: null } })
    expect(endDate()).not.toBeRequired()
  })
})

describe('IdofEntryForm — Today buttons', () => {
  it('writes todayStr into the date input and refreshes the preview', async () => {
    renderForm({ defaultValues: {} })
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/Pick a start date/))
    await userEvent.click(screen.getByRole('button', { name: 'Set Start Date to today' }))
    expect((screen.getByLabelText(/^Start Date/) as HTMLInputElement).value).toBe(TODAY)
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toMatch(/Pick a start date/))
  })

  it('is offered on all six date fields', () => {
    renderForm()
    for (const f of ['Request Date', 'Start Date', 'Reported date', 'Received date', 'Sent to Accounting', 'Accounting acknowledged']) {
      expect(screen.getByRole('button', { name: `Set ${f} to today` })).toBeInTheDocument()
    }
  })

  it('is hidden on a report-owned (read-only) row', () => {
    renderForm({ defaultValues: { start_date: TODAY, augmentation_report_id: 'report-1' } })
    expect(screen.queryByRole('button', { name: /to today/ })).toBeNull()
  })
})

describe('IdofEntryForm — field-level save errors', () => {
  it('shows a returned {error, field} under that field, flags it, and clears it on edit', async () => {
    const action = vi.fn(async () => ({ error: 'A temporary IDOF needs an end date.', field: 'end_date' }))
    const { container } = renderForm({
      action,
      defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: '2026-12-31' },
      editingId: 'row-1',
    })
    fireEvent.submit(container.querySelector('form')!)

    const msg = await screen.findByText('A temporary IDOF needs an end date.')
    const input = endDate()!
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')).toBe(msg.id)
    expect(input).toHaveClass('border-red-500')
    await waitFor(() => expect(input).toHaveFocus())
    // Shown once: the bottom line is only for errors without a field.
    expect(screen.getAllByText('A temporary IDOF needs an end date.')).toHaveLength(1)

    fireEvent.change(input, { target: { value: '2027-01-02' } })
    await waitFor(() => expect(screen.queryByText('A temporary IDOF needs an end date.')).toBeNull())
    expect(input).not.toHaveAttribute('aria-invalid')
  })

  it('shows an error without a field at the bottom of the form', async () => {
    const action = vi.fn(async () => ({ error: 'Could not save. Please try again.' }))
    const { container } = renderForm({ action })
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText('Could not save. Please try again.')).toBeInTheDocument()
  })
})

describe('IdofEntryForm — Received by', () => {
  it('renders a picker with a "Me" chip first that applies the plain name', async () => {
    const { container } = renderForm({
      currentUserName: 'Ana Cruz',
      receiverSuggestions: [{ employeeId: null, name: 'Dan Nilda' }],
    })
    const chips = screen.getAllByRole('button', { name: /^Use / })
    const names = chips.map((c) => c.getAttribute('aria-label'))
    expect(names.indexOf('Use Me (Ana Cruz)')).toBeGreaterThanOrEqual(0)
    expect(names.indexOf('Use Me (Ana Cruz)')).toBeLessThan(names.indexOf('Use Dan Nilda'))

    await userEvent.click(screen.getByRole('button', { name: 'Use Me (Ana Cruz)' }))
    const typed = container.querySelector('input[type="hidden"][name="received_by"]') as HTMLInputElement
    expect(typed.value).toBe('Ana Cruz')
    expect(container.querySelector('input[name="received_by_employee_id"]')).toHaveValue('')
  })

  it('shows reporter suggestions under "Reported before"', () => {
    renderForm({ reporterSuggestions: [{ employeeId: null, name: 'Cara Diaz' }] })
    expect(screen.getByText('Reported before')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use Cara Diaz' })).toBeInTheDocument()
  })

  it('has no Me chip when the current user name is unknown', () => {
    renderForm({ currentUserName: null })
    expect(screen.queryByRole('button', { name: /^Use Me/ })).toBeNull()
  })
})
