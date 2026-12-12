// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.a11y.test.tsx
//
// Screen readers must hear every helper line under a control: the static help,
// the amber date warning and the save error are all part of its accessible
// description (aria-describedby), and no described-by id may dangle.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
// A stand-in that renders the file input the way the real uploader does with its describedBy prop.
vi.mock('@/components/reports/EagerUploader', () => ({
  default: ({ describedBy }: { describedBy?: string }) => <input type="file" data-testid="photo-input" aria-describedby={describedBy} />,
}))
vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async () => null),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  getTrainingWarningsForGuards: vi.fn(async () => ({})),
}))
const lookup = vi.hoisted(() => vi.fn())
vi.mock('./actions', () => ({ findIdofNumberMatches: lookup }))

const TODAY = '2026-09-24'
const SENT_HELP = 'The day you told Accounting about this IDOF.'
const ACK_HELP = 'The day Accounting replied that they received it.'
const ORDER_WARNING = 'Accounting acknowledged date is before the date it was sent to Accounting.'
const empty = { foreign: [], foreignTotal: 0, local: [], localTotal: 0 }

beforeEach(() => { lookup.mockReset(); lookup.mockResolvedValue(empty) })
afterEach(() => { cleanup(); vi.useRealTimers() })

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
  const action = vi.fn(async () => ({}) as { error?: string; field?: string })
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
  return { ...utils, action, form: utils.container.querySelector('form') as HTMLFormElement }
}
const sent = () => screen.getByLabelText('Sent to Accounting')
const ack = () => screen.getByLabelText('Accounting acknowledged')
const setValue = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })

// Every id a control points at must exist in the DOM, or the description silently loses text.
function expectNoDanglingIds(root: HTMLElement) {
  const controls = Array.from(root.querySelectorAll('input, select, textarea, button'))
  const described = controls.filter((el) => el.hasAttribute('aria-describedby'))
  for (const el of described) {
    const ids = (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean)
    expect(ids.length, `empty aria-describedby on ${el.outerHTML.slice(0, 80)}`).toBeGreaterThan(0)
    for (const id of ids) {
      expect(root.ownerDocument.getElementById(id), `dangling id ${id}`).not.toBeNull()
    }
  }
  return described
}

describe('IdofEntryForm — helper text is announced', () => {
  it('describes both accounting inputs by their help text', () => {
    renderForm()
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
    expect(ack()).toHaveAccessibleDescription(ACK_HELP)
  })

  it('leaves aria-describedby off a control that has nothing to describe it', () => {
    renderForm()
    expect(screen.getByLabelText('Post Assignment *')).not.toHaveAttribute('aria-describedby')
    expect(screen.getByLabelText('Start Date *')).not.toHaveAttribute('aria-describedby')
  })

  it('adds a date warning to the description, and drops it again when fixed', () => {
    renderForm()
    setValue(ack(), '2026-09-20')
    setValue(sent(), '2026-09-22')
    expect(screen.getByText(ORDER_WARNING)).toBeInTheDocument()
    expect(ack()).toHaveAccessibleDescription(`${ORDER_WARNING} ${ACK_HELP}`)
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
    setValue(ack(), '2026-09-23')
    expect(ack()).toHaveAccessibleDescription(ACK_HELP)
    expectNoDanglingIds(document.body)
  })

  it('describes a date that has only a warning (no static help) by that warning', () => {
    renderForm()
    setValue(screen.getByLabelText('Request Date'), '2026-09-30')
    expect(screen.getByLabelText('Request Date')).toHaveAccessibleDescription('Request date is in the future.')
  })

  it('lists the save error first, then the warning and the help', async () => {
    const error = 'Accounting acknowledged date cannot be before it was sent.'
    const { form } = renderForm({ action: vi.fn(async () => ({ error, field: 'accounting_confirmed_at' })) })
    setValue(ack(), '2026-09-20')
    setValue(sent(), '2026-09-22')
    await act(async () => { fireEvent.submit(form) })
    await screen.findByText(error)
    expect(ack()).toHaveAttribute('aria-invalid', 'true')
    expect(ack()).toHaveAccessibleDescription(`${error} ${ORDER_WARNING} ${ACK_HELP}`)
    // The sibling keeps only its own help.
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
    expectNoDanglingIds(document.body)
  })

  it('describes End Date by the permanent-post help, and by the import note when auto-filled', () => {
    renderForm({
      defaultValues: { start_date: TODAY, post_type: 'permanent', end_date: '2026-12-31', synthetic_end_date: true },
      editingId: 'row-1',
    })
    const end = screen.getByLabelText(/^End Date/)
    const lines = end.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)!.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toBe('Only for a permanent post that has ended.')
    expect(lines[1]).toMatch(/end date/i)
    expectNoDanglingIds(document.body)
  })

  it('has no End Date description on a temporary post with nothing to say', () => {
    renderForm({ defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: '2026-12-31' }, editingId: 'row-1' })
    expect(screen.getByLabelText(/^End Date/)).not.toHaveAttribute('aria-describedby')
  })

  it('has no dangling described-by id anywhere on a loaded, warning-laden form', () => {
    const { container } = renderForm({
      defaultValues: {
        start_date: '2026-09-30', request_date: '2026-10-05', reported_date: '2026-09-20', received_date: '2026-09-19',
        accounting_informed_at: '2026-09-22', accounting_confirmed_at: '2026-09-21',
        post_type: 'permanent', end_date: '2026-12-31', synthetic_end_date: true,
      },
      editingId: 'row-1',
    })
    const described = expectNoDanglingIds(container)
    // The accounting pair, End Date and the warned dates are all covered.
    expect(described.length).toBeGreaterThanOrEqual(5)
  })

  it('describes IDOF Number by the duplicate-number note once the lookup answers', async () => {
    vi.useFakeTimers()
    lookup.mockResolvedValue({
      ...empty, localTotal: 1,
      local: [{ id: 'e-2', post: 'Gate 2', startDate: '2026-03-02', href: '/x' }],
    })
    const { container } = renderForm()
    const number = screen.getByLabelText('IDOF Number')
    expect(number).not.toHaveAttribute('aria-describedby')
    setValue(number, 'IDOF-77')
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(number).toHaveAccessibleDescription(/Also on Gate 2 here/)
    expectNoDanglingIds(container)
  })
})

describe('IdofEntryForm — "Recorded by" under Sent to Accounting', () => {
  const SAVED = '2026-09-22'
  const BY = 'Recorded by Maria Santos'
  const editing = (overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) =>
    renderForm({
      defaultValues: { start_date: TODAY, accounting_informed_at: SAVED },
      editingId: 'row-1',
      informedBy: 'Maria Santos',
      ...overrides,
    })

  it('shows who recorded the saved date and adds it to the accessible description', () => {
    const { container } = editing()
    expect(screen.getByText(BY)).toBeInTheDocument()
    expect(sent()).toHaveAccessibleDescription(`${SENT_HELP} ${BY}`)
    expectNoDanglingIds(container)
  })

  it('hides the line when the date is edited, and again when put back to the saved value', () => {
    const { container } = editing()
    setValue(sent(), '2026-09-23')
    expect(screen.queryByText(BY)).not.toBeInTheDocument()
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
    expectNoDanglingIds(container)
    setValue(sent(), SAVED)
    expect(screen.getByText(BY)).toBeInTheDocument()
  })

  it('hides the line when the date is cleared', () => {
    const { container } = editing()
    setValue(sent(), '')
    expect(screen.queryByText(BY)).not.toBeInTheDocument()
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
    expectNoDanglingIds(container)
  })

  it('hides the line when the Today shortcut changes the date', () => {
    editing({ todayStr: '2026-09-30' })
    fireEvent.click(screen.getByLabelText('Set Sent to Accounting to today'))
    expect(screen.queryByText(BY)).not.toBeInTheDocument()
  })

  it('shows nothing when the name is unknown, the date is blank, or the entry is new', () => {
    editing({ informedBy: null })
    expect(screen.queryByText(/Recorded by/)).not.toBeInTheDocument()
    cleanup()
    editing({ defaultValues: { start_date: TODAY } })
    expect(screen.queryByText(/Recorded by/)).not.toBeInTheDocument()
    cleanup()
    editing({ editingId: null })
    expect(screen.queryByText(/Recorded by/)).not.toBeInTheDocument()
    expect(sent()).toHaveAccessibleDescription(SENT_HELP)
  })
})

describe('IdofEntryForm — "Acknowledged by" under Accounting acknowledged', () => {
  const ACK_BY_HELP = 'Who at Accounting replied (optional). Cleared if you clear the acknowledged date.'
  const ackBy = () => screen.getByLabelText('Acknowledged by') as HTMLInputElement

  it('is an optional text input capped at 120 with a placeholder, described by its hint', () => {
    const { container } = renderForm()
    expect(ackBy().type).toBe('text')
    expect(ackBy().name).toBe('accounting_confirmed_by_name')
    expect(ackBy().maxLength).toBe(120)
    expect(ackBy().required).toBe(false)
    expect(ackBy().placeholder).toBe('Accounting staff name')
    expect(ackBy()).toHaveAccessibleDescription(ACK_BY_HELP)
    expectNoDanglingIds(container)
  })

  it('shows the saved name and submits it with the form', () => {
    const { form } = renderForm({ defaultValues: { start_date: TODAY, accounting_confirmed_at: '2026-09-21', accounting_confirmed_by_name: 'Ana Reyes' } })
    expect(ackBy().value).toBe('Ana Reyes')
    expect(new FormData(form).get('accounting_confirmed_by_name')).toBe('Ana Reyes')
  })

  it('announces a save error for the field: aria-invalid plus the message first in the description', async () => {
    const error = '"Acknowledged by" is too long: use at most 120 characters.'
    const { form, container } = renderForm({ action: vi.fn(async () => ({ error, field: 'accounting_confirmed_by_name' })) })
    await act(async () => { fireEvent.submit(form) })
    await screen.findByText(error)
    expect(ackBy()).toHaveAttribute('aria-invalid', 'true')
    expect(ackBy()).toHaveAccessibleDescription(`${error} ${ACK_BY_HELP}`)
    expectNoDanglingIds(container)
  })
})

describe('IdofEntryForm — photo upload hint', () => {
  const PHOTO_HINT = 'Upload one or more supporting photos (scan, Viber screenshot, etc.). You can add more later by editing this entry.'

  it('describes the photo input by its hint text', () => {
    const { container } = renderForm()
    const input = screen.getByTestId('photo-input')
    const hint = screen.getByText(PHOTO_HINT)
    expect(hint.id).toBeTruthy()
    expect(input.getAttribute('aria-describedby')?.split(/\s+/)).toContain(hint.id)
    expect(input).toHaveAccessibleDescription(PHOTO_HINT)
    expectNoDanglingIds(container)
  })

  it('uses the form-wide id naming (<uid>-photo_urls-help), like every other help line', () => {
    renderForm()
    expect(screen.getByText(PHOTO_HINT).id).toMatch(/-photo_urls-help$/)
  })
})
