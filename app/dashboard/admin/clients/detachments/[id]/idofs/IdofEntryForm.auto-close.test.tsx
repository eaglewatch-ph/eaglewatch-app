// "Close this store automatically when this line ends?" (auto-close PR 2b, T5): shown for a temporary line with an end date that is the
// store's last; required when shown; hidden otherwise; re-shown when the server says another change made this the last line.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'
import { etonPosts } from '@/lib/post-proposals/test-fixtures'
import type { IdofEntry } from '@/types/master-lists'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []), getEmployeeById: vi.fn(async () => null) }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({ getTrainingWarningsForGuards: vi.fn(async () => ({})) }))

const TODAY = '2026-09-24'
afterEach(() => cleanup())

type FormProps = React.ComponentProps<typeof IdofEntryForm>
function renderForm(overrides: Partial<FormProps> = {}) {
  const action = vi.fn(async () => ({}))
  render(
    <IdofEntryForm action={action} detachmentId="det-1" detachmentName="Test Site" defaultValues={{ start_date: TODAY }}
      livePosts={etonPosts()} ledger={[]} todayStr={TODAY} previewFailed={false} userId="user-1" storeStatus="operational" {...overrides} />,
  )
  return { action }
}
const question = () => screen.queryByText(/Close this store automatically when this line ends\?/)
const fill = (postType: string, end: string) => {
  fireEvent.change(screen.getByLabelText(/^Post Type/), { target: { value: postType } })
  const e = screen.queryByLabelText(/^End Date/)
  if (e) fireEvent.change(e, { target: { value: end } })
}

describe('IdofEntryForm — close automatically when this line ends?', () => {
  it('a permanent line is not asked', () => {
    renderForm()
    expect(question()).toBeNull()
  })

  it('a temporary line with an end date that is the last asks, with two required radios and the help text', () => {
    renderForm()
    fill('temporary', '2026-12-01')
    expect(question()).toBeInTheDocument()
    const yes = screen.getByRole('radio', { name: /Yes, close it automatically/ })
    const no = screen.getByRole('radio', { name: /No, keep the store open/ })
    expect(yes).toHaveAttribute('name', 'auto_close_when_ended')
    expect(yes).toBeRequired()
    expect(no).toBeRequired()
    expect(screen.getByText(/closed 3 days after the last day, once no guards are posted/)).toBeInTheDocument()
  })

  it('is not asked when another line ends later (the ledger says this is not the last line)', () => {
    renderForm({ ledger: [{ id: 'other', end_date: '2027-03-01' } as IdofEntry] })
    fill('temporary', '2026-12-01')
    expect(question()).toBeNull()
  })

  it('is not asked for a closed store', () => {
    renderForm({ storeStatus: 'terminated' })
    fill('temporary', '2026-12-01')
    expect(question()).toBeNull()
  })

  it('edit mode prefills the stored answer', () => {
    renderForm({
      editingId: 'i1',
      defaultValues: { start_date: TODAY, post_type: 'temporary', end_date: '2026-12-01', auto_close_when_ended: false },
      ledger: [{ id: 'i1', end_date: '2026-12-01' } as IdofEntry],
    })
    expect(screen.getByRole('radio', { name: /No, keep the store open/ })).toBeChecked()
    expect(screen.getByRole('radio', { name: /Yes, close it automatically/ })).not.toBeChecked()
  })
})
