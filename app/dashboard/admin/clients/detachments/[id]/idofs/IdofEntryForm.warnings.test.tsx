// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.warnings.test.tsx
//
// Non-blocking hints in the entry form: date sanity lines under the date fields
// and the debounced duplicate-IDOF-number lookup. Save is never blocked.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))
const lookup = vi.hoisted(() => vi.fn())
vi.mock('./actions', () => ({ findIdofNumberMatches: lookup }))

const TODAY = '2026-09-24'
const empty = { foreign: [], foreignTotal: 0, local: [], localTotal: 0 }
const match = (over: Record<string, unknown> = {}) => ({
  id: 'e-1', detachmentId: 'det-2', detachmentName: 'Other Site', post: 'Gate 2', startDate: '2026-03-02',
  href: '/dashboard/admin/clients/detachments/det-2/idofs/e-1', ...over,
})

beforeEach(() => { vi.useFakeTimers(); lookup.mockReset(); lookup.mockResolvedValue(empty) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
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
  return { ...utils, action, form: utils.container.querySelector('form') as HTMLFormElement }
}
const field = (c: HTMLElement, name: string) => c.querySelector(`input[name="${name}"]`) as HTMLInputElement
const setValue = (el: HTMLInputElement, value: string) => fireEvent.change(el, { target: { value } })
async function advance(ms: number) { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

describe('IdofEntryForm — date hints', () => {
  it('shows an amber hint under the field from the live values and updates as they change', () => {
    const { container } = renderForm()
    expect(screen.queryByText(/before the request date/)).toBeNull()
    setValue(field(container, 'request_date'), '2026-09-30')
    expect(screen.getByText('Start date is before the request date.')).toBeInTheDocument()
    expect(screen.getByText('Request date is in the future.')).toBeInTheDocument()
    setValue(field(container, 'request_date'), '2026-09-01')
    expect(screen.queryByText(/before the request date/)).toBeNull()
    expect(screen.queryByText(/in the future/)).toBeNull()
  })

  it('hints received-before-reported and accounting order, against the server PHT today', () => {
    const { container } = renderForm()
    setValue(field(container, 'reported_date'), '2026-09-20')
    setValue(field(container, 'received_date'), '2026-09-19')
    expect(screen.getByText('Received date is before the reported date.')).toBeInTheDocument()
    setValue(field(container, 'accounting_informed_at'), '2026-09-22')
    setValue(field(container, 'accounting_confirmed_at'), '2026-09-21')
    expect(screen.getByText('Accounting acknowledged date is before the date it was sent to Accounting.')).toBeInTheDocument()
    // 2026-09-25 is tomorrow in PHT per the prop, whatever the browser clock says.
    setValue(field(container, 'received_date'), '2026-09-25')
    expect(screen.getByText('Received date is in the future.')).toBeInTheDocument()
  })

  it('never blocks Save: the form still submits with warnings showing', () => {
    const { container, action, form } = renderForm()
    setValue(field(container, 'request_date'), '2026-09-30')
    expect(screen.getByText('Request date is in the future.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.submit(form)
    expect(action).toHaveBeenCalledTimes(1)
  })
})

describe('IdofEntryForm — IDOF number lookup', () => {
  it('debounces 400 ms, then asks once with the trimmed number', async () => {
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(300)
    setValue(field(container, 'idof_number'), ' A-12 ')
    await advance(399)
    expect(lookup).not.toHaveBeenCalled()
    await advance(1)
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith('det-1', 'A-12', null)
  })

  it('passes the entry being edited as excludeId', async () => {
    const { container } = renderForm({ editingId: 'edit-1', defaultValues: { start_date: TODAY, idof_number: 'Z-9' } })
    await advance(400)
    expect(lookup).toHaveBeenCalledWith('det-1', 'Z-9', 'edit-1')
    setValue(field(container, 'idof_number'), 'Z-10')
    await advance(400)
    expect(lookup).toHaveBeenLastCalledWith('det-1', 'Z-10', 'edit-1')
  })

  it('makes no call for a blank number and clears an earlier warning', async () => {
    lookup.mockResolvedValue({ ...empty, foreign: [match()], foreignTotal: 1 })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText(/is already used on Other Site/)).toBeInTheDocument()
    lookup.mockClear()
    setValue(field(container, 'idof_number'), '   ')
    await advance(500)
    expect(lookup).not.toHaveBeenCalled()
    expect(screen.queryByText(/is already used on/)).toBeNull()
  })

  it('lets a slow earlier lookup finish after a newer one without overwriting it', async () => {
    let resolveSlow!: (v: unknown) => void
    lookup.mockImplementationOnce(() => new Promise((r) => { resolveSlow = r }))
    lookup.mockResolvedValueOnce({ ...empty, foreign: [match({ detachmentName: 'Newer Site' })], foreignTotal: 1 })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    setValue(field(container, 'idof_number'), 'A-2')
    await advance(400)
    expect(screen.getByText(/is already used on Newer Site/)).toBeInTheDocument()
    await act(async () => { resolveSlow({ ...empty, foreign: [match({ detachmentName: 'Older Site' })], foreignTotal: 1 }) })
    expect(screen.queryByText(/Older Site/)).toBeNull()
    expect(screen.getByText(/is already used on Newer Site/)).toBeInTheDocument()
  })

  it('never shows the old number\'s matches next to a newly typed number', async () => {
    let resolveB!: (v: unknown) => void
    lookup.mockResolvedValueOnce({ ...empty, foreign: [match({ detachmentName: 'Site For A' })], foreignTotal: 1 })
    lookup.mockImplementationOnce(() => new Promise((r) => { resolveB = r }))
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText(/IDOF No\. A-1 is already used on Site For A/)).toBeInTheDocument()
    setValue(field(container, 'idof_number'), 'B-2')
    // During the debounce and the request, A's match must not render against B.
    expect(screen.queryByText(/Site For A/)).toBeNull()
    await advance(400)
    expect(lookup).toHaveBeenLastCalledWith('det-1', 'B-2', null)
    expect(screen.queryByText(/Site For A/)).toBeNull()
    expect(screen.queryByText(/is already used on/)).toBeNull()
    await act(async () => { resolveB({ ...empty, foreign: [match({ detachmentName: 'Site For B' })], foreignTotal: 1 }) })
    expect(screen.getByText(/IDOF No\. B-2 is already used on Site For B/)).toBeInTheDocument()
  })

  it('shows amber with a link for another detachment, up to 3 plus "+N more"', async () => {
    lookup.mockResolvedValue({
      ...empty,
      foreign: [match({ id: 'a' }), match({ id: 'b', post: 'Gate 3' }), match({ id: 'c', post: 'Gate 4' })],
      foreignTotal: 5,
    })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText(/IDOF No\. A-1 is already used on Other Site, Gate 2, starting 2 Mar 2026/)).toBeInTheDocument()
    const links = screen.getAllByRole('link', { name: 'View' })
    expect(links).toHaveLength(3)
    expect(links[0]).toHaveAttribute('href', '/dashboard/admin/clients/detachments/det-2/idofs/e-1')
    expect(screen.getByText('+2 more')).toBeInTheDocument()
  })

  it('shows a neutral note for a same-detachment match', async () => {
    lookup.mockResolvedValue({ ...empty, local: [match({ detachmentId: 'det-1', post: 'Gate 1' })], localTotal: 1 })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText('Also on Gate 1 here (from 2 Mar 2026), normal when one IDOF covers several posts.')).toBeInTheDocument()
    expect(screen.queryByText(/is already used on/)).toBeNull()
  })

  it('summarises several local matches using localTotal', async () => {
    lookup.mockResolvedValue({ ...empty, local: [match({ post: 'Gate 1' }), match({ post: 'Gate 2' }), match({ post: 'Gate 3' })], localTotal: 6 })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText(/Also on 6 other posts here/)).toBeInTheDocument()
  })

  it('still warns when 6+ local matches exist alongside one foreign match', async () => {
    lookup.mockResolvedValue({
      foreign: [match()], foreignTotal: 1,
      local: [match({ post: 'Gate 1' }), match({ post: 'Gate 2' }), match({ post: 'Gate 3' })], localTotal: 7,
    })
    const { container } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.getByText(/is already used on Other Site/)).toBeInTheDocument()
    expect(screen.getByText(/Also on 7 other posts here/)).toBeInTheDocument()
  })

  it('shows no warning and only console.warns on an { error } result or a thrown call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    lookup.mockResolvedValueOnce({ error: "Couldn't check this IDOF number." })
    const { container, action, form } = renderForm()
    setValue(field(container, 'idof_number'), 'A-1')
    await advance(400)
    expect(screen.queryByText(/already used|Also on/)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
    lookup.mockRejectedValueOnce(new Error('boom'))
    setValue(field(container, 'idof_number'), 'A-2')
    await advance(400)
    expect(screen.queryByText(/already used|Also on/)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(2)
    // Save is not blocked either way.
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.submit(form)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('does not look anything up for a report-owned (read-only) row', async () => {
    renderForm({ defaultValues: { start_date: TODAY, idof_number: 'A-1', augmentation_report_id: 'r-1' } })
    await advance(500)
    expect(lookup).not.toHaveBeenCalled()
  })
})
