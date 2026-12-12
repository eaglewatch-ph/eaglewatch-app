// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.checklist.test.tsx
//
// Paper-trail checklist: ticks follow the live form, the Viber/Text screenshot
// prompt, and that it never blocks Save.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('./actions', () => ({ findIdofNumberMatches: vi.fn(async () => ({ foreign: [], foreignTotal: 0, local: [], localTotal: 0 })) }))
// Uploader stand-in: a visible file input, PhotoInput's aria-hidden fallback, and a button that reports one upload.
vi.mock('@/components/reports/EagerUploader', () => ({
  default: ({ onStateChange }: { onStateChange?: (s: { pending: boolean; hasError: boolean; urls: string[] }) => void }) => (
    <div>
      <input type="file" aria-label="Upload photos" />
      <input type="file" aria-hidden="true" />
      <button type="button" onClick={() => onStateChange?.({ pending: false, hasError: false, urls: ['https://x/u1.png'] })}>mock-upload</button>
    </div>
  ),
}))
// Picker stand-in: a text input carrying the free-text field's name, like the real hidden input does.
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ freeTextName, defaultFreeText }: { freeTextName?: string; defaultFreeText?: string }) => (
    <input type="text" name={freeTextName} defaultValue={defaultFreeText ?? ''} aria-label={freeTextName} />
  ),
}))

const TODAY = '2026-09-24'
afterEach(cleanup)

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
const checklist = () => screen.getByRole('region', { name: 'Paper trail checklist' })
const item = (label: string | RegExp) => within(checklist()).getByText(label).closest('li') as HTMLElement
const set = (c: HTMLElement, name: string, value: string) =>
  fireEvent.change(c.querySelector(`[name="${name}"]`) as HTMLInputElement, { target: { value } })

describe('IdofEntryForm — paper-trail checklist', () => {
  it('is a list with one line per piece of paperwork, all missing on a blank form', () => {
    renderForm()
    const list = within(checklist()).getByRole('list')
    expect(within(list).getAllByRole('listitem')).toHaveLength(5)
    for (const label of ['IDOF No.', 'Reported by + date', 'Received by + date', 'Photo / screenshot attached', 'Sent to Accounting']) {
      expect(item(label)).toHaveTextContent(/^.?\s*Missing:/)
    }
  })

  it('ticks each line live as the form is filled in, with the status in text', () => {
    const { container } = renderForm()
    set(container, 'idof_number', 'A-1')
    expect(item('IDOF No.')).toHaveTextContent('Done: IDOF No.')

    set(container, 'reported_by', 'Maria Santos')
    expect(item('Reported by + date')).toHaveTextContent('Missing: Reported by + date (date missing)')
    set(container, 'reported_date', '2026-09-20')
    expect(item('Reported by + date')).toHaveTextContent('Done: Reported by + date')

    set(container, 'received_date', '2026-09-21')
    expect(item('Received by + date')).toHaveTextContent('Missing: Received by + date (name missing)')
    set(container, 'received_by', 'Admin Reyes')
    expect(item('Received by + date')).toHaveTextContent('Done: Received by + date')

    set(container, 'accounting_informed_at', '2026-09-22')
    expect(item('Sent to Accounting')).toHaveTextContent('Done: Sent to Accounting')
  })

  it('reads a saved entry as already ticked, and counts kept photos', () => {
    renderForm({
      defaultValues: {
        start_date: TODAY, idof_number: 'B-2', reported_by: 'Maria', reported_date: '2026-09-01',
        received_by: 'Admin', received_date: '2026-09-02', photo_urls: ['https://x/a.png'],
      },
    })
    expect(item('IDOF No.')).toHaveTextContent('Done:')
    expect(item('Reported by + date')).toHaveTextContent('Done:')
    expect(item('Received by + date')).toHaveTextContent('Done:')
    expect(item('Photo / screenshot attached')).toHaveTextContent('Done:')
    expect(item('Sent to Accounting')).toHaveTextContent('Missing:')
  })

  it('ticks the photo line when a photo is uploaded, and un-ticks it when a kept one is removed', async () => {
    renderForm()
    await userEvent.click(screen.getByRole('button', { name: 'mock-upload' }))
    expect(item('Photo / screenshot attached')).toHaveTextContent('Done:')
    cleanup()
    renderForm({ defaultValues: { start_date: TODAY, photo_urls: ['https://x/a.png'] } })
    expect(item('Photo / screenshot attached')).toHaveTextContent('Done:')
    await userEvent.click(screen.getByRole('button', { name: 'Remove photo' }))
    expect(item('Photo / screenshot attached')).toHaveTextContent('Missing:')
  })

  it.each(['viber', 'text'])('turns the photo line into a screenshot prompt on IDOF Type %s with no photo', (type) => {
    const { container } = renderForm()
    expect(screen.queryByText('Viber/Text IDOF: attach the screenshot')).toBeNull()
    fireEvent.change(container.querySelector('select[name="idof_type"]') as HTMLSelectElement, { target: { value: type } })
    expect(within(checklist()).getByText('Viber/Text IDOF: attach the screenshot')).toBeInTheDocument()
    expect(within(checklist()).queryByText('Photo / screenshot attached')).toBeNull()
  })

  it('does not prompt for other types, or once a photo is attached', async () => {
    const { container } = renderForm()
    const select = container.querySelector('select[name="idof_type"]') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'email' } })
    expect(screen.queryByText('Viber/Text IDOF: attach the screenshot')).toBeNull()
    fireEvent.change(select, { target: { value: 'viber' } })
    expect(screen.getByText('Viber/Text IDOF: attach the screenshot')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'mock-upload' }))
    expect(screen.queryByText('Viber/Text IDOF: attach the screenshot')).toBeNull()
    expect(item('Photo / screenshot attached')).toHaveTextContent('Done:')
  })

  it('the prompt button is type="button", focuses the visible upload input and never submits', async () => {
    const { container, action } = renderForm({ defaultValues: { start_date: TODAY, idof_type: 'viber' } })
    const btn = within(checklist()).getByRole('button', { name: 'Go to upload' })
    expect(btn).toHaveAttribute('type', 'button')
    await userEvent.click(btn)
    expect(screen.getByLabelText('Upload photos')).toHaveFocus()
    expect(container.querySelector('input[aria-hidden="true"]')).not.toHaveFocus()
    expect(action).not.toHaveBeenCalled()
  })

  it('never blocks Save, even with every line missing', () => {
    const { action, form } = renderForm({ defaultValues: { start_date: TODAY, idof_type: 'text' } })
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    fireEvent.submit(form)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('is not rendered for a read-only report-owned row', () => {
    renderForm({ defaultValues: { start_date: TODAY, augmentation_report_id: 'r-1' } })
    expect(screen.queryByRole('region', { name: 'Paper trail checklist' })).toBeNull()
  })
})
