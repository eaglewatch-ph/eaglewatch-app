// app/dashboard/admin/clients/detachments/[id]/idofs/IdofEntryForm.pause.test.tsx
//
// The preview is paused while an imported (synthetic end date) row's start is
// past its kept cap AND the live End Date input is blank — the exact case
// validate-idof refuses. A typed end date, or moving the start back, resumes it.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import IdofEntryForm from './IdofEntryForm'

// The unsaved-changes guard navigates with the app router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
import { etonPosts } from '@/lib/post-proposals/test-fixtures'

vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

const TODAY = '2026-09-24'
const NOTE = /Preview paused: the start date is after this imported row's auto-filled end date\. Enter an end date or move the start back\./

afterEach(() => cleanup())

function renderForm(overrides: Partial<React.ComponentProps<typeof IdofEntryForm>> = {}) {
  return render(
    <IdofEntryForm
      action={vi.fn(async () => ({}))}
      detachmentId="det-1"
      detachmentName="Test Site"
      editingId="row-1"
      defaultValues={{ start_date: '2023-05-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true }}
      livePosts={etonPosts()}
      ledger={[]}
      todayStr={TODAY}
      previewFailed={false}
      userId="user-1"
      {...overrides}
    />,
  )
}

const start = () => screen.getByLabelText(/^Start Date/) as HTMLInputElement
const end = () => screen.getByLabelText(/^End Date/) as HTMLInputElement
const isPaused = () => !!screen.queryByText(NOTE)

describe('IdofEntryForm — preview paused past the auto-filled end date', () => {
  it('shows the preview (no note) while the start is within the auto-filled end date', async () => {
    renderForm()
    expect(await screen.findByRole('status')).toBeInTheDocument()
    expect(isPaused()).toBe(false)
  })

  it('pauses when the start moves past the cap and End Date is blank, replacing the preview', async () => {
    renderForm()
    await screen.findByRole('status')
    fireEvent.change(start(), { target: { value: '2026-09-01' } })
    expect(isPaused()).toBe(true)
    // The note takes the preview's place: one status region only.
    expect(screen.getAllByRole('status')).toHaveLength(1)
  })

  it('resumes when a valid end date is typed, and pauses again when it is cleared', async () => {
    renderForm()
    fireEvent.change(start(), { target: { value: '2026-09-01' } })
    expect(isPaused()).toBe(true)
    fireEvent.change(end(), { target: { value: '2026-12-31' } })
    expect(isPaused()).toBe(false)
    expect(screen.getByRole('status').textContent).not.toMatch(/Preview paused/)
    fireEvent.change(end(), { target: { value: '' } })
    expect(isPaused()).toBe(true)
  })

  it('resumes when the start is moved back within the cap', () => {
    renderForm()
    fireEvent.change(start(), { target: { value: '2026-09-01' } })
    expect(isPaused()).toBe(true)
    fireEvent.change(start(), { target: { value: '2023-12-31' } })
    expect(isPaused()).toBe(false)
  })

  it('is paused straight from mount when the saved start is already past the cap', () => {
    renderForm({ defaultValues: { start_date: '2026-09-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: true } })
    expect(isPaused()).toBe(true)
  })

  it('leaves the end-required rule unchanged (End Date still required while past the cap)', () => {
    renderForm()
    fireEvent.change(start(), { target: { value: '2026-09-01' } })
    expect(end()).toBeRequired()
    fireEvent.change(end(), { target: { value: '2026-12-31' } })
    expect(end()).toBeRequired()
  })

  it('never pauses a non-imported row', () => {
    renderForm({ defaultValues: { start_date: '2026-09-01', post_type: 'permanent', end_date: '2023-12-31', synthetic_end_date: false } })
    expect(isPaused()).toBe(false)
  })
})
